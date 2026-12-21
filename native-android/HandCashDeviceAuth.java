package io.handcash.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.security.keystore.StrongBoxUnavailableException;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

import org.json.JSONObject;

import java.security.KeyStore;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicReference;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Pure AndroidX BiometricPrompt + Keystore device unlock adapter for `handcash-mobile-app`
 * (zero Capacitor dependency).
 *
 * Upgrade continuity invariant (AGENTS.md):
 * - Preserves SharedPreferences(`handcash_device_auth`) keys (`cipher_b64`, `iv_b64`, `strongbox`).
 * - Preserves Keystore alias `handcash_device_unlock_v3` (read fallback `v2`, `v1`).
 * - Never shares or touches `handcash_vault_seal_v1` / `handcash_vault_seal`.
 */
public final class HandCashDeviceAuth {
    private static final String TAG = "HandCashDeviceAuth";
    public static final String PREFS = "handcash_device_auth";
    private static final String PREF_CIPHER = "cipher_b64";
    private static final String PREF_IV = "iv_b64";
    private static final String PREF_STRONGBOX = "strongbox";
    public static final String KEY_ALIAS = "handcash_device_unlock_v3";
    public static final String KEY_ALIAS_V2 = "handcash_device_unlock_v2";
    public static final String KEY_ALIAS_LEGACY = "handcash_device_unlock_v1";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    private HandCashDeviceAuth() {}

    public static String statusJson(Context ctx) {
        try {
            boolean available = canAuthenticate(ctx);
            SharedPreferences prefs = prefs(ctx);
            boolean enrolled = available && hasStoredSecret(prefs);
            boolean strongBox = prefs.getBoolean(PREF_STRONGBOX, false);
            if (enrolled && !strongBox) {
                strongBox = probeStrongBox(ctx);
            }
            JSONObject json = new JSONObject();
            json.put("available", available);
            json.put("enrolled", enrolled);
            json.put("strongBox", strongBox);
            json.put("hardwareBacked", strongBox);
            json.put("label", strongBox ? "Fingerprint / device lock" : "Device unlock");
            return json.toString();
        } catch (Throwable t) {
            Log.w(TAG, "statusJson failed", t);
            return null;
        }
    }

    /** Returns null on success, or a human-readable error message on failure/cancel. */
    public static String enroll(FragmentActivity activity, byte[] secret, String reason) {
        if (secret == null || secret.length == 0) {
            return "Unlock material required";
        }
        if (activity == null) {
            return "No activity";
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return "Device auth enroll must not block the main thread";
        }
        if (!canAuthenticate(activity)) {
            return "Device unlock is not available on this device";
        }

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<String> errorRef = new AtomicReference<>(null);
        final String promptReason = (reason == null || reason.trim().isEmpty())
                ? "Enable device unlock"
                : reason;

        activity.runOnUiThread(() -> {
            try {
                KeySelection selection = getOrCreateEnrollKey(activity);
                Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                try {
                    cipher.init(Cipher.ENCRYPT_MODE, selection.key);
                } catch (KeyPermanentlyInvalidatedException e) {
                    deleteAlias(KEY_ALIAS);
                    selection = createKeyPreferStrongBox();
                    cipher.init(Cipher.ENCRYPT_MODE, selection.key);
                }
                final boolean strongBox = selection.strongBox;
                Executor executor = ContextCompat.getMainExecutor(activity);
                BiometricPrompt prompt = new BiometricPrompt(
                        activity,
                        executor,
                        new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(
                                    @NonNull BiometricPrompt.AuthenticationResult result) {
                                try {
                                    Cipher c = result.getCryptoObject().getCipher();
                                    byte[] iv = c.getIV();
                                    byte[] encrypted = c.doFinal(secret);
                                    boolean committed = prefs(activity)
                                            .edit()
                                            .putString(PREF_CIPHER, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                                            .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
                                            .putBoolean(PREF_STRONGBOX, strongBox)
                                            .commit();
                                    if (!committed) {
                                        errorRef.set("Failed to persist enrolled device unlock secret");
                                    } else {
                                        deleteAlias(KEY_ALIAS_V2);
                                        deleteAlias(KEY_ALIAS_LEGACY);
                                    }
                                } catch (Exception e) {
                                    Log.w(TAG, "enroll encrypt failed", e);
                                    errorRef.set(e.getMessage() != null ? e.getMessage() : "enroll encrypt failed");
                                } finally {
                                    latch.countDown();
                                }
                            }

                            @Override
                            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                                errorRef.set(cancelledOr(errorCode, errString.toString()));
                                latch.countDown();
                            }
                        }
                );
                String subtitle = strongBox
                        ? "Seal unlock with this device's secure element"
                        : promptReason;
                prompt.authenticate(
                        buildPrompt("Enable device unlock", subtitle),
                        new BiometricPrompt.CryptoObject(cipher)
                );
            } catch (Exception e) {
                Log.w(TAG, "enroll failed", e);
                errorRef.set(e.getMessage() != null ? e.getMessage() : "enroll failed");
                latch.countDown();
            }
        });

        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "cancelled";
        }
        return errorRef.get();
    }

    /** Returns decrypted secret bytes on success, or null on cancel/failure. */
    public static byte[] unlock(FragmentActivity activity, String reason) {
        if (activity == null || Looper.myLooper() == Looper.getMainLooper()) {
            return null;
        }
        if (!canAuthenticate(activity) || !hasStoredSecret(prefs(activity))) {
            return null;
        }

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<byte[]> secretRef = new AtomicReference<>(null);
        final String promptReason = (reason == null || reason.trim().isEmpty())
                ? "Unlock HandCash"
                : reason;

        activity.runOnUiThread(() -> {
            try {
                SharedPreferences prefs = prefs(activity);
                byte[] iv = Base64.decode(prefs.getString(PREF_IV, ""), Base64.NO_WRAP);
                byte[] encrypted = Base64.decode(prefs.getString(PREF_CIPHER, ""), Base64.NO_WRAP);
                SecretKey key = getOrCreateKey(false);
                Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
                Executor executor = ContextCompat.getMainExecutor(activity);
                BiometricPrompt prompt = new BiometricPrompt(
                        activity,
                        executor,
                        new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(
                                    @NonNull BiometricPrompt.AuthenticationResult result) {
                                try {
                                    Cipher c = result.getCryptoObject().getCipher();
                                    secretRef.set(c.doFinal(encrypted));
                                } catch (Exception e) {
                                    Log.w(TAG, "unlock decrypt failed", e);
                                } finally {
                                    latch.countDown();
                                }
                            }

                            @Override
                            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                                latch.countDown();
                            }
                        }
                );
                prompt.authenticate(
                        buildPrompt("Unlock HandCash", promptReason),
                        new BiometricPrompt.CryptoObject(cipher)
                );
            } catch (Exception e) {
                Log.w(TAG, "unlock failed", e);
                latch.countDown();
            }
        });

        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
        return secretRef.get();
    }

    public static void clear(Context ctx) {
        if (ctx == null) return;
        prefs(ctx).edit().remove(PREF_CIPHER).remove(PREF_IV).remove(PREF_STRONGBOX).apply();
        deleteAlias(KEY_ALIAS);
        deleteAlias(KEY_ALIAS_V2);
        deleteAlias(KEY_ALIAS_LEGACY);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static boolean hasStoredSecret(SharedPreferences prefs) {
        return prefs.contains(PREF_CIPHER) && prefs.contains(PREF_IV);
    }

    private static int allowedAuthenticators() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return BiometricManager.Authenticators.BIOMETRIC_STRONG
                    | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
        }
        return BiometricManager.Authenticators.BIOMETRIC_STRONG;
    }

    private static boolean canAuthenticate(Context ctx) {
        try {
            BiometricManager mgr = BiometricManager.from(ctx);
            return mgr.canAuthenticate(allowedAuthenticators()) == BiometricManager.BIOMETRIC_SUCCESS;
        } catch (Exception e) {
            Log.w(TAG, "canAuthenticate failed", e);
            return false;
        }
    }

    private static void deleteAlias(String alias) {
        try {
            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);
            if (ks.containsAlias(alias)) ks.deleteEntry(alias);
        } catch (Exception e) {
            Log.w(TAG, "clear keystore failed for " + alias, e);
        }
    }

    private static final class KeySelection {
        final SecretKey key;
        final boolean strongBox;

        KeySelection(SecretKey key, boolean strongBox) {
            this.key = key;
            this.strongBox = strongBox;
        }
    }

    private static KeySelection createKeyPreferStrongBox() throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                SecretKey key = generateAesKey(true);
                return new KeySelection(key, true);
            } catch (StrongBoxUnavailableException ignored) {
                // Fall back to TEE.
            } catch (Exception e) {
                Log.i(TAG, "StrongBox request failed — falling back to TEE: " + e.getMessage());
            }
        }
        return new KeySelection(generateAesKey(false), false);
    }

    private static SecretKey getOrCreateKey(boolean createIfMissing) throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            return (SecretKey) ks.getKey(KEY_ALIAS, null);
        }
        if (ks.containsAlias(KEY_ALIAS_V2)) {
            return (SecretKey) ks.getKey(KEY_ALIAS_V2, null);
        }
        if (ks.containsAlias(KEY_ALIAS_LEGACY)) {
            return (SecretKey) ks.getKey(KEY_ALIAS_LEGACY, null);
        }
        if (!createIfMissing) {
            throw new IllegalStateException("No device unlock key enrolled");
        }
        return createKeyPreferStrongBox().key;
    }

    private static KeySelection getOrCreateEnrollKey(Context ctx) throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            SecretKey existing = (SecretKey) ks.getKey(KEY_ALIAS, null);
            if (existing != null) {
                return new KeySelection(existing, probeStrongBoxForKey(ctx, existing));
            }
        }
        return createKeyPreferStrongBox();
    }

    private static SecretKey generateAesKey(boolean strongBox) throws Exception {
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec.Builder builder = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(false);
        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            builder.setIsStrongBoxBacked(true);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setUserAuthenticationParameters(
                    0,
                    KeyProperties.AUTH_BIOMETRIC_STRONG | KeyProperties.AUTH_DEVICE_CREDENTIAL
            );
        }
        kg.init(builder.build());
        return kg.generateKey();
    }

    private static boolean probeStrongBox(Context ctx) {
        try {
            return probeStrongBoxForKey(ctx, getOrCreateKey(false));
        } catch (Exception e) {
            return prefs(ctx).getBoolean(PREF_STRONGBOX, false);
        }
    }

    private static boolean probeStrongBoxForKey(Context ctx, SecretKey key) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                SecretKeyFactory factory = SecretKeyFactory.getInstance(key.getAlgorithm(), ANDROID_KEYSTORE);
                KeyInfo info = (KeyInfo) factory.getKeySpec(key, KeyInfo.class);
                return info.getSecurityLevel() == KeyProperties.SECURITY_LEVEL_STRONGBOX;
            }
            return prefs(ctx).getBoolean(PREF_STRONGBOX, false);
        } catch (Exception e) {
            return prefs(ctx).getBoolean(PREF_STRONGBOX, false);
        }
    }

    private static BiometricPrompt.PromptInfo buildPrompt(String title, String subtitle) {
        BiometricPrompt.PromptInfo.Builder builder = new BiometricPrompt.PromptInfo.Builder()
                .setTitle(title)
                .setSubtitle(subtitle)
                .setAllowedAuthenticators(allowedAuthenticators());
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            builder.setNegativeButtonText("Cancel");
        }
        return builder.build();
    }

    private static String cancelledOr(int code, String message) {
        if (code == BiometricPrompt.ERROR_USER_CANCELED
                || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                || code == BiometricPrompt.ERROR_CANCELED) {
            return "cancelled";
        }

        return message;
    }
}
