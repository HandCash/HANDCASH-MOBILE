package io.handcash.mobile;

import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.View;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import com.google.androidgamesdk.GameActivity;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;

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
    private static final String CRASH_LOG_REL_PATH = "logs/handcash-mobile-crash.log";
    private static final int MAX_CRASH_LOG_BYTES = 16 * 1024;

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
        maybeShowPreviousCrashLog(filesDir);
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

    private void maybeShowPreviousCrashLog(File filesDir) {
        try {
            final File crashFile = new File(filesDir, CRASH_LOG_REL_PATH);
            if (!crashFile.isFile() || crashFile.length() <= 0L) {
                return;
            }
            final String logText = readFileTailUtf8(crashFile, MAX_CRASH_LOG_BYTES).trim();
            if (logText.isEmpty()) {
                return;
            }
            View root = getWindow() != null ? getWindow().getDecorView() : null;
            if (root == null) return;
            root.post(() -> {
                if (isFinishing() || isDestroyed()) return;
                try {
                    float density = Math.max(getResources().getDisplayMetrics().density, 1f);
                    int pad = Math.round(16f * density);
                    TextView textView = new TextView(this);
                    textView.setText(logText);
                    textView.setTypeface(Typeface.MONOSPACE);
                    textView.setTextSize(11f);
                    textView.setTextIsSelectable(true);
                    textView.setPadding(pad, pad, pad, pad);

                    ScrollView scrollView = new ScrollView(this);
                    scrollView.addView(textView);

                    new AlertDialog.Builder(this)
                            .setTitle("Previous crash log")
                            .setView(scrollView)
                            .setPositiveButton("Copy", (dialog, which) -> {
                                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                                if (cm != null) {
                                    cm.setPrimaryClip(ClipData.newPlainText("HandCash crash log", logText));
                                    Toast.makeText(this, "Crash log copied", Toast.LENGTH_SHORT).show();
                                }
                            })
                            .setNeutralButton("Clear", (dialog, which) -> {
                                //noinspection ResultOfMethodCallIgnored
                                crashFile.delete();
                                Toast.makeText(this, "Crash log cleared", Toast.LENGTH_SHORT).show();
                            })
                            .setNegativeButton("Close", null)
                            .show();
                } catch (Throwable ignored) {
                    // Never let diagnostic UI interfere with wallet startup.
                }
            });
        } catch (Throwable ignored) {
            // Never let diagnostic UI interfere with wallet startup.
        }
    }

    private static String readFileTailUtf8(File file, int maxBytes) throws Exception {
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long len = raf.length();
            long start = Math.max(0L, len - maxBytes);
            int toRead = (int) Math.min(len - start, maxBytes);
            byte[] buf = new byte[toRead];
            raf.seek(start);
            raf.readFully(buf);
            String text = new String(buf, StandardCharsets.UTF_8);
            return start > 0L ? "...\n" + text : text;
        }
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
