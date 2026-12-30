package io.handcash.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Typeface;
import android.media.AudioAttributes;
import android.media.SoundPool;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.webkit.MimeTypeMap;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import com.google.androidgamesdk.GameActivity;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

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
    private static final int REQ_PICK_FILE = 4107;
    private static final long CLIPBOARD_WAIT_MS = 2_000L;
    private static final int MAX_PICKED_FILE_BYTES = 64 * 1024 * 1024;
    private static final String PICKED_CACHE_DIR = "picked-files";
    private static final String SFX_CACHE_DIR = "handcash-sfx";

    static {
        System.loadLibrary("handcash_mobile_app");
    }

    private volatile long lastPausedAtMs = 0L;
    private volatile boolean pendingSuspendGap = false;
    private final Object filePickLock = new Object();
    private CountDownLatch pendingPickLatch = null;
    private final AtomicReference<String> pendingPickResult = new AtomicReference<>(null);
    private final Object soundLock = new Object();
    private SoundPool soundPool = null;
    private final Map<String, Integer> sfxSampleIds = new HashMap<>();
    private final Set<Integer> sfxLoadedIds = new HashSet<>();
    private final Set<Integer> sfxPendingPlayIds = new HashSet<>();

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

    // --- Wallet SFX JNI callback (Android SoundPool backed by cached synthesized WAVs) ---

    @SuppressWarnings("unused")
    public void playSfx(final String slug, final byte[] wavBytes) {
        if (slug == null || slug.isEmpty() || wavBytes == null || wavBytes.length == 0) {
            return;
        }
        try {
            final String safeSlug = slug.replaceAll("[^A-Za-z0-9._-]", "_");
            synchronized (soundLock) {
                if (isFinishing() || isDestroyed()) {
                    return;
                }
                if (soundPool == null) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_GAME)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build();
                    soundPool = new SoundPool.Builder()
                            .setMaxStreams(4)
                            .setAudioAttributes(attrs)
                            .build();
                    soundPool.setOnLoadCompleteListener((pool, sampleId, status) -> {
                        boolean shouldPlay;
                        synchronized (soundLock) {
                            if (status == 0) {
                                sfxLoadedIds.add(sampleId);
                            } else {
                                Log.w("HandCashMobile", "SoundPool load failed sampleId=" + sampleId + " status=" + status);
                                sfxSampleIds.values().removeIf(id -> id == sampleId);
                            }
                            shouldPlay = sfxPendingPlayIds.remove(sampleId);
                        }
                        if (status == 0 && shouldPlay) {
                            if (pool.play(sampleId, 1f, 1f, 1, 0, 1f) == 0) Log.w("HandCashMobile", "SoundPool play returned 0 on load complete sampleId=" + sampleId);
                        }
                    });
                }
                Integer existingId = sfxSampleIds.get(safeSlug);
                if (existingId != null) {
                    if (sfxLoadedIds.contains(existingId)) {
                        if (soundPool.play(existingId, 1f, 1f, 1, 0, 1f) == 0) Log.w("HandCashMobile", "SoundPool play returned 0 slug=" + safeSlug + " sampleId=" + existingId);
                    } else {
                        sfxPendingPlayIds.add(existingId);
                    }
                    return;
                }
                File dir = new File(getCacheDir(), SFX_CACHE_DIR);
                if (!dir.exists() && !dir.mkdirs()) {
                    return;
                }
                File wavFile = new File(dir, "hc-" + safeSlug + "-v2.wav");
                if (!wavFile.isFile() || wavFile.length() != wavBytes.length) {
                    File tmp = new File(dir, "hc-" + safeSlug + "-v2.tmp");
                    try (OutputStream out = new FileOutputStream(tmp)) {
                        out.write(wavBytes);
                    }
                    if (!tmp.renameTo(wavFile)) {
                        try (OutputStream out = new FileOutputStream(wavFile)) {
                            out.write(wavBytes);
                        }
                        //noinspection ResultOfMethodCallIgnored
                        tmp.delete();
                    }
                }
                int sampleId = soundPool.load(wavFile.getAbsolutePath(), 1);
                if (sampleId != 0) {
                    sfxSampleIds.put(safeSlug, sampleId);
                    sfxPendingPlayIds.add(sampleId);
                }
            }
        } catch (Throwable t) {
            Log.w("HandCashMobile", "playSfx failed slug=" + slug, t);
        }
    }

    // --- Clipboard JNI callbacks (Android ClipboardManager) ---

    @SuppressWarnings("unused")
    public boolean clipboardSetText(final String text) {
        final String value = text != null ? text : "";
        final AtomicBoolean ok = new AtomicBoolean(false);
        final Runnable task = () -> {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) return;
                if (value.isEmpty() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    cm.clearPrimaryClip();
                } else {
                    cm.setPrimaryClip(ClipData.newPlainText("HandCash", value));
                }
                ok.set(true);
            } catch (Throwable ignored) {
                ok.set(false);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
            return ok.get();
        }
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(() -> {
            try {
                task.run();
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(CLIPBOARD_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return ok.get();
    }

    @SuppressWarnings("unused")
    public String clipboardGetText() {
        final AtomicReference<String> out = new AtomicReference<>(null);
        final Runnable task = () -> {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return;
                ClipData clip = cm.getPrimaryClip();
                if (clip == null || clip.getItemCount() <= 0) return;
                CharSequence cs = clip.getItemAt(0).coerceToText(this);
                if (cs != null) {
                    out.set(cs.toString());
                }
            } catch (Throwable ignored) {
                out.set(null);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
            return out.get();
        }
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(() -> {
            try {
                task.run();
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(CLIPBOARD_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return out.get();
    }

    // --- Soft keyboard / IME JNI callbacks ---

    @SuppressWarnings("unused")
    public void showSoftInput(final String inputType, final boolean multiline) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            try {
                View target = getCurrentFocus();
                if (target == null && getWindow() != null) {
                    target = getWindow().getDecorView();
                }
                if (target == null) return;
                if (!target.hasFocus()) {
                    target.requestFocus();
                }
                InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) {
                    imm.showSoftInput(target, InputMethodManager.SHOW_IMPLICIT);
                }
            } catch (Throwable ignored) {
                // Never crash the host when IME service is unavailable.
            }
        });
    }

    @SuppressWarnings("unused")
    public void hideSoftInput() {
        runOnUiThread(() -> {
            try {
                View target = getCurrentFocus();
                if (target == null && getWindow() != null) {
                    target = getWindow().getDecorView();
                }
                if (target == null) return;
                InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null && target.getWindowToken() != null) {
                    imm.hideSoftInputFromWindow(target.getWindowToken(), 0);
                }
            } catch (Throwable ignored) {
                // Never crash the host when IME service is unavailable.
            }
        });
    }

    // --- File picker JNI callback (Storage Access Framework; no storage permissions required) ---

    @SuppressWarnings("unused")
    public String pickFile(final String filterName, final String[] extensions) {
        if (Looper.myLooper() == Looper.getMainLooper() || isFinishing() || isDestroyed()) {
            return null;
        }
        final CountDownLatch latch = new CountDownLatch(1);
        synchronized (filePickLock) {
            if (pendingPickLatch != null) {
                pendingPickResult.set(null);
                pendingPickLatch.countDown();
            }
            pendingPickResult.set(null);
            pendingPickLatch = latch;
        }
        runOnUiThread(() -> {
            try {
                if (isFinishing() || isDestroyed()) {
                    completePendingPick(null);
                    return;
                }
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] mimeTypes = resolveMimeTypes(extensions);
                if (mimeTypes.length == 1) {
                    intent.setType(mimeTypes[0]);
                } else {
                    intent.setType("*/*");
                    if (mimeTypes.length > 1) {
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes);
                    }
                }
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(intent, REQ_PICK_FILE);
            } catch (Throwable ignored) {
                completePendingPick(null);
            }
        });
        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            completePendingPick(null);
        }
        return pendingPickResult.get();
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_FILE) {
            return;
        }
        if (resultCode != Activity.RESULT_OK || data == null || data.getData() == null) {
            completePendingPick(null);
            return;
        }
        final Uri uri = data.getData();
        new Thread(() -> {
            String path = copyContentUriToCache(uri);
            completePendingPick(path);
        }, "handcash-pick-copy").start();
    }

    @Override
    protected void onDestroy() {
        completePendingPick(null);
        synchronized (soundLock) {
            if (soundPool != null) {
                try {
                    soundPool.release();
                } catch (Throwable ignored) {
                    // Ignore teardown errors.
                }
                soundPool = null;
            }
            sfxSampleIds.clear();
            sfxLoadedIds.clear();
            sfxPendingPlayIds.clear();
        }
        super.onDestroy();
    }

    private void completePendingPick(String path) {
        synchronized (filePickLock) {
            pendingPickResult.set(path);
            if (pendingPickLatch != null) {
                pendingPickLatch.countDown();
                pendingPickLatch = null;
            }
        }
    }

    private static String[] resolveMimeTypes(String[] extensions) {
        if (extensions == null || extensions.length == 0) {
            return new String[0];
        }
        Set<String> mimes = new LinkedHashSet<>();
        MimeTypeMap map = MimeTypeMap.getSingleton();
        for (String raw : extensions) {
            if (raw == null) continue;
            String ext = raw.trim().toLowerCase(Locale.ROOT);
            if (ext.startsWith(".")) ext = ext.substring(1);
            if (ext.isEmpty()) continue;
            String mime = map.getMimeTypeFromExtension(ext);
            if (mime != null && !mime.isEmpty()) {
                mimes.add(mime);
            }
        }
        return mimes.toArray(new String[0]);
    }

    private String copyContentUriToCache(Uri uri) {
        try {
            ContentResolver resolver = getContentResolver();
            String displayName = queryDisplayName(resolver, uri);
            String safeName = sanitizeFileName(displayName);
            File dir = new File(getCacheDir(), PICKED_CACHE_DIR);
            if (!dir.exists() && !dir.mkdirs()) {
                return null;
            }
            File dest = new File(dir, System.currentTimeMillis() + "-" + safeName);
            try (InputStream in = resolver.openInputStream(uri);
                 OutputStream out = new FileOutputStream(dest)) {
                if (in == null) return null;
                byte[] buf = new byte[8192];
                long total = 0L;
                int n;
                while ((n = in.read(buf)) >= 0) {
                    total += n;
                    if (total > MAX_PICKED_FILE_BYTES) {
                        //noinspection ResultOfMethodCallIgnored
                        dest.delete();
                        return null;
                    }
                    out.write(buf, 0, n);
                }
            }
            return dest.getAbsolutePath();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private String queryDisplayName(ContentResolver resolver, Uri uri) {
        Cursor cursor = null;
        try {
            cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Throwable ignored) {
            // Fall back to a generated name.
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
        return "upload";
    }

    private static String sanitizeFileName(String raw) {
        String name = raw == null ? "upload" : raw.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) {
            name = name.substring(slash + 1);
        }
        name = name.replace("\0", "").replace("..", "_");
        if (name.isEmpty()) {
            return "upload";
        }
        List<String> parts = new ArrayList<>();
        for (String part : name.split("[^A-Za-z0-9._-]+")) {
            if (!part.isEmpty()) parts.add(part);
        }
        return parts.isEmpty() ? "upload" : String.join("_", parts);
    }
}
