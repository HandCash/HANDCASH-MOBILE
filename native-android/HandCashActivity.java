package io.handcash.mobile;

import android.os.Bundle;
import android.view.View;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import com.google.androidgamesdk.GameActivity;

import java.io.File;

/**
 * Thin pure-Rust native Android host (`GameActivity` -> `libhandcash_mobile_app.so`).
 *
 * Wires the exact JNI entrypoints defined in `handcash-mobile-app/src/lib.rs` and
 * `handcash-mobile-app/src/android_adapters.rs`:
 * - `nativeSetAppPaths(filesDir, noBackupDir)` -> preserves `getFilesDir()/durable`
 *   and `getNoBackupFilesDir()/brc39-archive`.
 * - `nativeRegisterAdapters(this)` -> provides `HandCashVaultSeal` (`handcash_vault_seal_v1`)
 *   and `HandCashDeviceAuth` (`handcash_device_unlock_v3/v2/v1`).
 * - `nativeSetViewportInsets(...)` -> feeds system bar, cutout, and IME insets in dp to aeon-native.
 *
 * BRC-249 suspension freshness invariant:
 * - Tracks `lastPausedAtMs` on `onPause`/`onStop` and records `SUSPEND_GAP_THRESHOLD_MS = 15_000L`
 *   so the Rust runtime trips `holdingFreshness` (`ensure_holding_fresh`) after gaps > 15 s.
 */
public class HandCashActivity extends GameActivity {
    public static final long SUSPEND_GAP_THRESHOLD_MS = 15_000L;

    static {
        System.loadLibrary("handcash_mobile_app");
    }

    private volatile long lastPausedAtMs = 0L;
    private volatile boolean pendingSuspendGap = false;

    private static native void nativeSetAppPaths(String filesDir, String noBackupDir);
    private static native void nativeRegisterAdapters(Object hostObj);
    private static native void nativeSetViewportInsets(
            float safeTop,
            float safeRight,
            float safeBottom,
            float safeLeft,
            float imeBottom
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        File filesDir = getFilesDir();
        File noBackupDir = getNoBackupFilesDir();
        nativeSetAppPaths(
                filesDir.getAbsolutePath(),
                noBackupDir != null ? noBackupDir.getAbsolutePath() : null
        );
        nativeRegisterAdapters(this);

        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        installInsetsListener();
    }

    @Override
    protected void onPause() {
        lastPausedAtMs = System.currentTimeMillis();
        super.onPause();
    }

    @Override
    protected void onStop() {
        if (lastPausedAtMs == 0L) {
            lastPausedAtMs = System.currentTimeMillis();
        }
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (lastPausedAtMs > 0L) {
            long elapsed = System.currentTimeMillis() - lastPausedAtMs;
            if (elapsed > SUSPEND_GAP_THRESHOLD_MS) {
                pendingSuspendGap = true;
            }
            lastPausedAtMs = 0L;
        }
    }

    /** True if the last background suspend exceeded the BRC-249 15 s freshness threshold. */
    @SuppressWarnings("unused")
    public boolean consumePendingSuspendGap() {
        boolean gap = pendingSuspendGap;
        pendingSuspendGap = false;
        return gap;
    }

    private void installInsetsListener() {
        View root = getWindow() != null ? getWindow().getDecorView() : null;
        if (root == null) return;
        final float density = Math.max(getResources().getDisplayMetrics().density, 1f);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, windowInsets) -> {
            Insets safe = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            nativeSetViewportInsets(
                    safe.top / density,
                    safe.right / density,
                    safe.bottom / density,
                    safe.left / density,
                    ime.bottom / density
            );
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(root);
    }

    // --- JNI callbacks expected by handcash-mobile-app/src/android_adapters.rs ---

    @SuppressWarnings("unused")
    public byte[] getOrCreateVaultSealKey(boolean createIfMissing) {
        return HandCashVaultSeal.getOrCreateVaultSealKey(this, createIfMissing);
    }

    @SuppressWarnings("unused")
    public String deviceAuthStatusJson() {
        return HandCashDeviceAuth.statusJson(this);
    }

    @SuppressWarnings("unused")
    public String deviceAuthEnroll(byte[] secret, String reason) {
        return HandCashDeviceAuth.enroll(this, secret, reason);
    }

    @SuppressWarnings("unused")
    public byte[] deviceAuthUnlock(String reason) {
        return HandCashDeviceAuth.unlock(this, reason);
    }

    @SuppressWarnings("unused")
    public void deviceAuthClear() {
        HandCashDeviceAuth.clear(this);
    }
}
