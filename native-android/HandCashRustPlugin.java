package io.handcash.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Capacitor bridge to the headless pure-Rust mobile runtime (`libhandcash_mobile.so`).
 *
 * - Injects Capacitor's exact existing mobile paths (`getFilesDir()/durable` and
 *   `getNoBackupFilesDir()/brc39-archive`) so upgrades preserve vaults and history.
 * - Provides a non-auth-bound Android Keystore AES-256-GCM wrapping key
 *   (`handcash_vault_seal_v1`) for Rust `seal.rs` without touching `DeviceAuthPlugin`'s
 *   biometric aliases (`handcash_device_unlock_v3/v2/v1`).
 * - Fails closed / reports `available: false` cleanly if `libhandcash_mobile.so` is not
 *   bundled in this APK (e.g. TS-only build).
 */
@CapacitorPlugin(name = "HandCashRust")
public class HandCashRustPlugin extends Plugin {
    private static final String TAG = "HandCashRust";
    private static final String SEAL_PREFS = "handcash_vault_seal";
    private static final String SEAL_KEY_ALIAS = "handcash_vault_seal_v1";
    private static final String KEY_WRAPPED_B64 = "wrapped_b64";
    private static final String KEY_IV_B64 = "iv_b64";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding";

    private static final boolean LIBRARY_LOADED;
    private static final String LOAD_ERROR;

    static {
        boolean loaded = false;
        String err = null;
        try {
            System.loadLibrary("handcash_mobile");
            loaded = true;
        } catch (UnsatisfiedLinkError e) {
            err = e.getMessage() != null ? e.getMessage() : "libhandcash_mobile.so not bundled";
        }
        LIBRARY_LOADED = loaded;
        LOAD_ERROR = err;
    }

    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Object initLock = new Object();
    private volatile long nativeHandle = 0L;
    private volatile String initError = null;

    private native long nativeInit(String configJson);
    private static native String nativeInvoke(long handle, String method, String paramsJson);
    private static native String nativeLifecycle(long handle, String eventJson);
    private static native void nativeShutdown(long handle);

    @Override
    public void load() {
        super.load();
        if (LIBRARY_LOADED) {
            ensureInitialized(false);
        }
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (initLock) {
            if (nativeHandle != 0L) {
                nativeShutdown(nativeHandle);
                nativeHandle = 0L;
            }
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private boolean ensureInitialized(boolean testnet) {
        if (!LIBRARY_LOADED) return false;
        if (nativeHandle != 0L) return true;
        synchronized (initLock) {
            if (nativeHandle != 0L) return true;
            try {
                Context ctx = getContext();
                File userDataDir = ctx.getFilesDir();
                File durableDir = new File(userDataDir, "durable");
                File archiveDir = new File(ctx.getNoBackupFilesDir(), "brc39-archive");
                JSONObject cfg = new JSONObject();
                cfg.put("userDataDir", userDataDir.getAbsolutePath());
                cfg.put("durableDir", durableDir.getAbsolutePath());
                cfg.put("brc39ArchiveDir", archiveDir.getAbsolutePath());
                cfg.put("testnet", testnet);
                long h = nativeInit(cfg.toString());
                if (h == 0L) {
                    initError = "nativeInit returned null handle";
                    return false;
                }
                nativeHandle = h;
                initError = null;
                return true;
            } catch (Throwable t) {
                initError = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
                Log.w(TAG, "init failed: " + initError);
                return false;
            }
        }
    }

    /**
     * Called from Rust JNI (`AndroidKeystoreSealProvider`) to load or create the 32-byte
     * AES-256-GCM vault seal key wrapped under `handcash_vault_seal_v1` in Android Keystore.
     * Never creates or overwrites a key when `createIfMissing == false` (unseal fail-closed).
     */
    @SuppressWarnings("unused")
    public synchronized byte[] getOrCreateVaultSealKey(boolean createIfMissing) {
        try {
            Context ctx = getContext();
            if (ctx == null) return null;
            SharedPreferences prefs = ctx.getSharedPreferences(SEAL_PREFS, Context.MODE_PRIVATE);
            String wrappedB64 = prefs.getString(KEY_WRAPPED_B64, null);
            String ivB64 = prefs.getString(KEY_IV_B64, null);

            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);

            if (wrappedB64 != null && ivB64 != null) {
                SecretKey master = (SecretKey) ks.getKey(SEAL_KEY_ALIAS, null);
                if (master == null) return null;
                Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, master, new GCMParameterSpec(128, Base64.decode(ivB64, Base64.NO_WRAP)));
                byte[] raw = cipher.doFinal(Base64.decode(wrappedB64, Base64.NO_WRAP));
                return raw.length == 32 ? raw : null;
            }

            if (!createIfMissing) {
                return null;
            }

            SecretKey master = (SecretKey) ks.getKey(SEAL_KEY_ALIAS, null);
            if (master == null) {
                KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
                KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(
                        SEAL_KEY_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
                )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .setUserAuthenticationRequired(false);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    spec.setUnlockedDeviceRequired(false);
                }
                gen.init(spec.build());
                master = gen.generateKey();
            }

            byte[] freshKey = new byte[32];
            new SecureRandom().nextBytes(freshKey);
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, master);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(freshKey);
            boolean committed = prefs.edit()
                    .putString(KEY_WRAPPED_B64, Base64.encodeToString(ct, Base64.NO_WRAP))
                    .putString(KEY_IV_B64, Base64.encodeToString(iv, Base64.NO_WRAP))
                    .commit();
            return committed ? freshKey : null;
        } catch (Throwable t) {
            Log.w(TAG, "vault seal key provider failed: " + t.getClass().getSimpleName());
            return null;
        }
    }

    /** Called from Rust background threads to push coalesced `EngineViewPatch` JSON. */
    @SuppressWarnings("unused")
    public void onNativeEvent(String eventJson) {
        try {
            JSObject ev = new JSObject(eventJson);
            notifyListeners("rustEvent", ev, false);
        } catch (Throwable t) {
            Log.w(TAG, "invalid native event JSON");
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        boolean ready = LIBRARY_LOADED && ensureInitialized(false);
        ret.put("available", ready);
        if (!ready) {
            ret.put("error", !LIBRARY_LOADED ? LOAD_ERROR : (initError != null ? initError : "not initialized"));
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void invoke(PluginCall call) {
        String method = call.getString("method");
        if (method == null || method.isEmpty()) {
            call.reject("method is required");
            return;
        }
        String paramsJson = call.getString("paramsJson", "{}");
        if (!ensureInitialized(false)) {
            call.reject("Rust mobile runtime unavailable: " + (initError != null ? initError : LOAD_ERROR));
            return;
        }
        final long handle = nativeHandle;
        executor.execute(() -> {
            try {
                String envelope = nativeInvoke(handle, method, paramsJson);
                JSObject ret = new JSObject();
                ret.put("envelope", envelope);
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject("nativeInvoke failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void lifecycle(PluginCall call) {
        String event = call.getString("event");
        if (event == null || event.isEmpty()) {
            call.reject("event is required");
            return;
        }
        if (!ensureInitialized(false)) {
            JSObject ret = new JSObject();
            ret.put("available", false);
            call.resolve(ret);
            return;
        }
        final long handle = nativeHandle;
        final long nowMs = System.currentTimeMillis();
        executor.execute(() -> {
            try {
                JSONObject ev = new JSONObject();
                ev.put("event", event);
                ev.put("nowMs", nowMs);
                String envelope = nativeLifecycle(handle, ev.toString());
                JSObject ret = new JSObject();
                ret.put("envelope", envelope);
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject("nativeLifecycle failed: " + t.getMessage());
            }
        });
    }
}
