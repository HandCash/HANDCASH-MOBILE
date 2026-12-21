package io.handcash.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import java.security.KeyStore;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Non-auth-bound Android Keystore AES-256-GCM wrapping key provider for Rust vault sealing.
 *
 * Keystore separation invariant (AGENTS.md):
 * - Uses alias `handcash_vault_seal_v1` and SharedPreferences(`handcash_vault_seal`).
 * - Never touches `HandCashDeviceAuth` aliases (`handcash_device_unlock_v3/v2/v1`) or prefs.
 * - Unseal (`createIfMissing == false`) is strictly fail-closed: never creates or overwrites a key.
 */
public final class HandCashVaultSeal {
    private static final String TAG = "HandCashVaultSeal";
    public static final String SEAL_PREFS = "handcash_vault_seal";
    public static final String SEAL_KEY_ALIAS = "handcash_vault_seal_v1";
    private static final String KEY_WRAPPED_B64 = "wrapped_b64";
    private static final String KEY_IV_B64 = "iv_b64";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding";

    private HandCashVaultSeal() {}

    public static synchronized byte[] getOrCreateVaultSealKey(Context ctx, boolean createIfMissing) {
        if (ctx == null) {
            return null;
        }
        try {
            SharedPreferences prefs = ctx.getSharedPreferences(SEAL_PREFS, Context.MODE_PRIVATE);
            String wrappedB64 = prefs.getString(KEY_WRAPPED_B64, null);
            String ivB64 = prefs.getString(KEY_IV_B64, null);

            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);

            if (wrappedB64 != null && ivB64 != null) {
                SecretKey master = (SecretKey) ks.getKey(SEAL_KEY_ALIAS, null);
                if (master == null) {
                    return null;
                }
                Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
                cipher.init(
                        Cipher.DECRYPT_MODE,
                        master,
                        new GCMParameterSpec(128, Base64.decode(ivB64, Base64.NO_WRAP))
                );
                byte[] raw = cipher.doFinal(Base64.decode(wrappedB64, Base64.NO_WRAP));
                return raw.length == 32 ? raw : null;
            }

            if (!createIfMissing) {
                return null;
            }

            SecretKey master = (SecretKey) ks.getKey(SEAL_KEY_ALIAS, null);
            if (master == null) {
                KeyGenerator gen = KeyGenerator.getInstance(
                        KeyProperties.KEY_ALGORITHM_AES,
                        ANDROID_KEYSTORE
                );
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
}
