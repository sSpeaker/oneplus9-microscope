package com.homelab.microscope;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.ImageFormat;
import android.graphics.Rect;
import android.graphics.YuvImage;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Log;
import android.util.Range;
import android.util.Size;
import android.view.Surface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Camera2 controller. One capture session with three outputs that never changes while running:
 *   - YUV preview  -> JPEG frames for the MJPEG stream (encoded only while somebody watches)
 *   - JPEG max     -> full-resolution photos (single capture() calls, the preview keeps running)
 *   - H.264 encoder input surface -> video recording (only targeted by the repeating request while recording)
 * Every setting change just replaces the repeating request, so the stream never stalls.
 */
public final class Cam {
    static final String TAG = "Microscope";
    static final File MEDIA_DIR = new File("/sdcard/Microscope");

    // ---------------------------------------------------------------- settings
    public static final class Settings {
        String af = "manual";          // manual | continuous | auto
        float focus = 0f;              // diopters, 0 = infinity
        String ae = "auto";            // auto | manual
        int iso = 100;
        long exp = 16_666_667L;        // ns
        int ev = 0;                    // AE compensation steps (auto exposure)
        String awb = "auto";
        boolean awbLock = false;
        float zoom = 1f;
        float cx = 0.5f, cy = 0.5f;    // zoom centre in un-zoomed frame units (the microscope circle centre)
        boolean torch = false;
        int quality = 80;              // preview JPEG quality
        String preview = "1280x960";
        String nr = "fast";            // off | fast | hq
        String edge = "fast";

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("af", af).put("focus", focus).put("ae", ae).put("iso", iso).put("exp", exp).put("ev", ev)
                 .put("awb", awb).put("awbLock", awbLock).put("zoom", zoom).put("cx", cx).put("cy", cy).put("torch", torch)
                 .put("quality", quality).put("preview", preview).put("nr", nr).put("edge", edge);
            } catch (Exception ignored) { }
            return o;
        }

        static Settings fromJson(String s) {
            Settings r = new Settings();
            if (s == null) return r;
            try {
                JSONObject o = new JSONObject(s);
                r.af = o.optString("af", r.af); r.focus = (float) o.optDouble("focus", r.focus);
                r.ae = o.optString("ae", r.ae); r.iso = o.optInt("iso", r.iso); r.exp = o.optLong("exp", r.exp);
                r.ev = o.optInt("ev", r.ev); r.awb = o.optString("awb", r.awb); r.awbLock = o.optBoolean("awbLock", r.awbLock);
                r.zoom = (float) o.optDouble("zoom", r.zoom);
                r.cx = (float) o.optDouble("cx", r.cx); r.cy = (float) o.optDouble("cy", r.cy); r.torch = o.optBoolean("torch", r.torch);
                r.quality = o.optInt("quality", r.quality); r.preview = o.optString("preview", r.preview);
                r.nr = o.optString("nr", r.nr); r.edge = o.optString("edge", r.edge);
            } catch (Exception ignored) { }
            return r;
        }
    }

    // ---------------------------------------------------------------- state
    private final Context ctx;
    private final SharedPreferences prefs;
    private final HandlerThread thread = new HandlerThread("cam");
    private final Handler h;
    private final ExecutorService jpegExec = Executors.newSingleThreadExecutor();
    private final ExecutorService ioExec = Executors.newSingleThreadExecutor();
    private final AtomicBoolean encoding = new AtomicBoolean(false);

    volatile Settings s;
    private String camId = "0";
    private CameraCharacteristics ch;
    private CameraDevice dev;
    private CameraCaptureSession session;
    private ImageReader previewReader, photoReader;
    private Size previewSize, photoSize, videoSize;
    private MediaCodec encoder;
    private Surface encoderSurface;
    private volatile String error = null;

    // latest preview frame
    private final Object frameLock = new Object();
    private byte[] frame;
    private String frameCrop = "0,0,1,1";
    private long frameSeq;
    volatile long lastFrameRequest = 0;    // stream/snapshot consumers announce themselves here
    final java.util.concurrent.atomic.AtomicInteger streamClients = new java.util.concurrent.atomic.AtomicInteger();
    private long fpsT0 = System.nanoTime(); private int fpsN = 0; volatile float fps = 0; private volatile long lastFrameNs = 0;

    // live values from capture results
    volatile long liveExp, liveFrameDur; volatile int liveIso, afState = -1; volatile float liveFocus;

    // photo
    private volatile CompletableFuture<File> photoFuture;
    private volatile File photoTarget;

    // recording
    private final Object recLock = new Object();
    private volatile boolean recording = false;
    private MediaMuxer muxer; private int muxTrack = -1; private MediaFormat encFormat;
    private long recPts0 = -1; private File recFile; volatile long recSince = 0; private boolean gotKey = false;
    private Thread drainThread;

    Cam(Context c) {
        ctx = c;
        prefs = c.getSharedPreferences("cam", Context.MODE_PRIVATE);
        String fc = prefs.getString("freeCrop", "");
        freeCrop = fc.isEmpty() ? null : Boolean.valueOf(fc);
        thread.start();
        h = new Handler(thread.getLooper());
    }

    // ---------------------------------------------------------------- lifecycle
    void start(boolean boot) {
        String def = prefs.getString("defaults", null), cur = prefs.getString("current", null);
        s = Settings.fromJson(boot && def != null ? def : (cur != null ? cur : def));
        h.post(this::open);
    }

    void stop() {
        h.post(() -> {
            stopRecordingInternal();
            if (session != null) { try { session.close(); } catch (Exception ignored) { } session = null; }
            if (dev != null) { dev.close(); dev = null; }
        });
    }

    private void open() {
        try {
            CameraManager cm = ctx.getSystemService(CameraManager.class);
            for (String id : cm.getCameraIdList()) {
                CameraCharacteristics c = cm.getCameraCharacteristics(id);
                Integer f = c.get(CameraCharacteristics.LENS_FACING);
                if (f != null && f == CameraMetadata.LENS_FACING_BACK) { camId = id; break; }
            }
            ch = cm.getCameraCharacteristics(camId);
            StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            previewSize = pick(map.getOutputSizes(ImageFormat.YUV_420_888), parseSize(s.preview, 1280, 960));
            photoSize = largest(map.getOutputSizes(ImageFormat.JPEG));
            videoSize = pick(map.getOutputSizes(MediaCodec.class), new Size(1440, 1080));
            cm.openCamera(camId, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice d) { dev = d; createSession(); }
                @Override public void onDisconnected(CameraDevice d) { d.close(); dev = null; error = "camera disconnected"; h.postDelayed(Cam.this::open, 2000); }
                @Override public void onError(CameraDevice d, int e) { d.close(); dev = null; error = "camera error " + e; h.postDelayed(Cam.this::open, 3000); }
            }, h);
        } catch (SecurityException | CameraAccessException e) {
            error = "open failed: " + e; Log.e(TAG, error); h.postDelayed(this::open, 3000);
        }
    }

    private void createSession() {
        try {
            previewReader = ImageReader.newInstance(previewSize.getWidth(), previewSize.getHeight(), ImageFormat.YUV_420_888, 3);
            previewReader.setOnImageAvailableListener(this::onPreview, h);
            photoReader = ImageReader.newInstance(photoSize.getWidth(), photoSize.getHeight(), ImageFormat.JPEG, 2);
            photoReader.setOnImageAvailableListener(this::onPhoto, h);
            setupEncoder();
            List<OutputConfiguration> outs = new ArrayList<>();
            outs.add(new OutputConfiguration(previewReader.getSurface()));
            outs.add(new OutputConfiguration(photoReader.getSurface()));
            if (encoderSurface != null) outs.add(new OutputConfiguration(encoderSurface));
            Executor ex = h::post;
            dev.createCaptureSession(new SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outs, ex,
                new CameraCaptureSession.StateCallback() {
                    @Override public void onConfigured(CameraCaptureSession cs) { session = cs; error = null; applyNow(); }
                    @Override public void onConfigureFailed(CameraCaptureSession cs) {
                        Log.e(TAG, "session config failed, retrying without the encoder");
                        if (encoderSurface != null) { releaseEncoder(); createSession(); } else error = "session config failed";
                    }
                }));
        } catch (Exception e) { error = "session: " + e; Log.e(TAG, error, e); }
    }

    // ---------------------------------------------------------------- repeating request
    void update(Settings n) {
        boolean sizeChanged = !n.preview.equals(s.preview);
        s = n;
        prefs.edit().putString("current", n.toJson().toString()).apply();
        if (sizeChanged) h.post(this::restartSession); else h.post(this::applyNow);
    }

    private void restartSession() {
        stopRecordingInternal();
        if (session != null) { try { session.close(); } catch (Exception ignored) { } session = null; }
        if (previewReader != null) previewReader.close();
        if (photoReader != null) photoReader.close();
        releaseEncoder();
        StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        previewSize = pick(map.getOutputSizes(ImageFormat.YUV_420_888), parseSize(s.preview, 1280, 960));
        if (dev != null) createSession(); else open();
    }

    private CaptureRequest.Builder build(int template) throws CameraAccessException {
        Settings c = s;
        CaptureRequest.Builder b = dev.createCaptureRequest(template);
        b.addTarget(previewReader.getSurface());
        if (recording && encoderSurface != null) b.addTarget(encoderSurface);
        b.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
        // focus
        if ("manual".equals(c.af)) {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF);
            b.set(CaptureRequest.LENS_FOCUS_DISTANCE, clamp(c.focus, 0f, minFocus()));
        } else if ("continuous".equals(c.af)) {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
        } else {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO);
        }
        // exposure
        b.set(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE, CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_50HZ);
        if ("manual".equals(c.ae)) {
            b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_OFF);
            Range<Integer> isoR = ch.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE);
            Range<Long> expR = ch.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE);
            long exp = Math.max(expR.getLower(), Math.min(expR.getUpper(), c.exp));
            b.set(CaptureRequest.SENSOR_SENSITIVITY, Math.max(isoR.getLower(), Math.min(isoR.getUpper(), c.iso)));
            b.set(CaptureRequest.SENSOR_EXPOSURE_TIME, exp);
            b.set(CaptureRequest.SENSOR_FRAME_DURATION, Math.max(33_333_333L, exp));
        } else {
            b.set(CaptureRequest.CONTROL_AE_MODE, c.torch ? CaptureRequest.CONTROL_AE_MODE_ON : CaptureRequest.CONTROL_AE_MODE_ON);
            Range<Integer> evR = ch.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
            b.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, Math.max(evR.getLower(), Math.min(evR.getUpper(), c.ev)));
            b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, new Range<>(15, 30));
        }
        // white balance
        b.set(CaptureRequest.CONTROL_AWB_MODE, awbMode(c.awb));
        b.set(CaptureRequest.CONTROL_AWB_LOCK, c.awbLock);
        // zoom (true sensor crop around the microscope circle centre), light, image processing
        b.set(CaptureRequest.CONTROL_ZOOM_RATIO, 1f);
        b.set(CaptureRequest.SCALER_CROP_REGION, cropRect(c));
        b.set(CaptureRequest.FLASH_MODE, c.torch ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
        b.set(CaptureRequest.NOISE_REDUCTION_MODE, "off".equals(c.nr) ? 0 : "hq".equals(c.nr) ? 2 : 1);
        b.set(CaptureRequest.EDGE_MODE, "off".equals(c.edge) ? 0 : "hq".equals(c.edge) ? 2 : 1);
        b.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF);
        return b;
    }

    /*
     * Zoom = sensor crop of 1/zoom of the frame, centred on (cx, cy) and kept inside the sensor. The HAL advertises
     * CENTER_ONLY cropping; whether it still honours an off-centre crop is checked on the first such request
     * (freeCrop). If it does not, the crop stays centred but just big enough to contain the wanted area, and the
     * UI magnifies the rest. Same formula in app.js (cropOf).
     */
    private volatile Boolean freeCrop = null;
    static float[] cropOf(float zoom, float cx, float cy, Boolean free) {
        float z = Math.max(1f, Math.min(10f, zoom)), w = 1f / z;
        if (Boolean.FALSE.equals(free)) {
            float half = Math.min(0.5f, Math.max(Math.abs(cx - 0.5f), Math.abs(cy - 0.5f)) + w / 2);
            return new float[] { 0.5f - half, 0.5f - half, 2 * half, 2 * half };
        }
        return new float[] { clamp(cx - w / 2, 0f, 1f - w), clamp(cy - w / 2, 0f, 1f - w), w, w };
    }
    private Rect cropRect(Settings c) {
        Rect a = ch.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
        float[] f = cropOf(c.zoom, c.cx, c.cy, freeCrop);
        int w = Math.round(a.width() * f[2]) & ~1, h = Math.round(a.height() * f[3]) & ~1;
        int x = Math.max(0, Math.min(a.width() - w, Math.round(a.width() * f[0]))), y = Math.max(0, Math.min(a.height() - h, Math.round(a.height() * f[1])));
        return new Rect(a.left + x, a.top + y, a.left + x + w, a.top + y + h);
    }
    private volatile float[] liveCrop = { 0, 0, 1, 1 };
    // crop of recent frames by sensor timestamp: every preview frame is sent with the crop it really has, so the UI
    // can lay it out right even when a new zoom reaches the picture seconds later (long exposures)
    private final java.util.LinkedHashMap<Long, float[]> cropByTs = new java.util.LinkedHashMap<Long, float[]>() {
        @Override protected boolean removeEldestEntry(java.util.Map.Entry<Long, float[]> e) { return size() > 32; }
    };
    private float[] cropAt(long ts) { synchronized (cropByTs) { float[] c = cropByTs.get(ts); return c != null ? c : liveCrop; } }

    private final CameraCaptureSession.CaptureCallback resultCb = new CameraCaptureSession.CaptureCallback() {
        @Override public void onCaptureCompleted(CameraCaptureSession cs, CaptureRequest r, TotalCaptureResult res) {
            Rect got = res.get(CaptureResult.SCALER_CROP_REGION), req = r.get(CaptureRequest.SCALER_CROP_REGION);
            if (got != null) {
                Rect a = ch.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
                liveCrop = new float[] { (got.left - a.left) / (float) a.width(), (got.top - a.top) / (float) a.height(), got.width() / (float) a.width(), got.height() / (float) a.height() };
                Long ts = res.get(CaptureResult.SENSOR_TIMESTAMP);
                if (ts != null) synchronized (cropByTs) { cropByTs.put(ts, liveCrop); }
                // first off-centre request tells whether the HAL really crops off-centre
                if (freeCrop == null && req != null) {
                    float tol = a.width() * 0.01f;
                    float offReq = Math.max(Math.abs(req.exactCenterX() - a.exactCenterX()), Math.abs(req.exactCenterY() - a.exactCenterY()));
                    if (offReq > a.width() * 0.03f) {
                        boolean followed = Math.abs(got.exactCenterX() - req.exactCenterX()) < tol && Math.abs(got.exactCenterY() - req.exactCenterY()) < tol;
                        freeCrop = followed;
                        prefs.edit().putString("freeCrop", String.valueOf(followed)).apply();
                        Log.i(TAG, "off-centre crop " + (followed ? "supported" : "NOT supported") + ": req " + req + " got " + got);
                        if (!followed) h.post(Cam.this::applyNow);
                    }
                }
            }
            Long e = res.get(CaptureResult.SENSOR_EXPOSURE_TIME); if (e != null) liveExp = e;
            Long fd = res.get(CaptureResult.SENSOR_FRAME_DURATION); if (fd != null) liveFrameDur = fd;
            Integer i = res.get(CaptureResult.SENSOR_SENSITIVITY); if (i != null) liveIso = i;
            Float f = res.get(CaptureResult.LENS_FOCUS_DISTANCE); if (f != null) liveFocus = f;
            Integer a = res.get(CaptureResult.CONTROL_AF_STATE); if (a != null) afState = a;
            // "AF once": when the scan locks, keep that distance as manual focus
            if ("auto".equals(s.af) && afPending && a != null
                    && (a == CaptureResult.CONTROL_AF_STATE_FOCUSED_LOCKED || a == CaptureResult.CONTROL_AF_STATE_NOT_FOCUSED_LOCKED)) {
                afPending = false;
                Settings n = copy(s); n.af = "manual"; if (f != null) n.focus = f; update(n);
            }
        }
    };
    private volatile boolean afPending = false;

    private void applyNow() {
        if (session == null || dev == null) return;
        try { session.setRepeatingRequest(build(recording ? CameraDevice.TEMPLATE_RECORD : CameraDevice.TEMPLATE_PREVIEW).build(), resultCb, h); }
        catch (Exception e) { error = "request: " + e; Log.e(TAG, error, e); }
    }

    /** One autofocus scan; the result becomes the manual focus distance. */
    void autofocus() {
        h.post(() -> {
            if (session == null) return;
            try {
                Settings n = copy(s); n.af = "auto"; s = n;
                CaptureRequest.Builder b = build(CameraDevice.TEMPLATE_PREVIEW);
                b.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_CANCEL);
                session.capture(b.build(), null, h);
                b.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START);
                afPending = true;
                session.capture(b.build(), resultCb, h);
                applyNow();
                h.postDelayed(() -> { if (afPending) { afPending = false; Settings m = copy(s); m.af = "manual"; m.focus = liveFocus; update(m); } }, 4000);
            } catch (Exception e) { error = "af: " + e; }
        });
    }

    // ---------------------------------------------------------------- preview frames
    private byte[] nv21;
    private void onPreview(ImageReader r) {
        Image img = r.acquireLatestImage();
        if (img == null) return;
        boolean wanted = streamClients.get() > 0 || System.currentTimeMillis() - lastFrameRequest < 3000;
        if (!wanted || !encoding.compareAndSet(false, true)) { img.close(); return; }   // drop if the encoder is busy
        try {
            final int w = img.getWidth(), hh = img.getHeight();
            if (nv21 == null || nv21.length != w * hh * 3 / 2) nv21 = new byte[w * hh * 3 / 2];
            toNv21(img, nv21, w, hh);
            final long ts = img.getTimestamp();
            img.close();
            final byte[] data = nv21; final int q = s.quality;
            jpegExec.execute(() -> {
                try {
                    ByteArrayOutputStream bo = new ByteArrayOutputStream(w * hh / 4);
                    new YuvImage(data, ImageFormat.NV21, w, hh, null).compressToJpeg(new Rect(0, 0, w, hh), q, bo);
                    float[] c = cropAt(ts);
                    String cs = String.format(java.util.Locale.ROOT, "%.4f,%.4f,%.4f,%.4f", c[0], c[1], c[2], c[3]);
                    synchronized (frameLock) { frame = bo.toByteArray(); frameCrop = cs; frameSeq++; frameLock.notifyAll(); }
                    fpsN++; long now = System.nanoTime(); lastFrameNs = now;
                    if (now - fpsT0 > 1_000_000_000L) { fps = fpsN * 1e9f / (now - fpsT0); fpsN = 0; fpsT0 = now; }
                } finally { encoding.set(false); }
            });
        } catch (Exception e) { img.close(); encoding.set(false); }
    }

    private static void toNv21(Image img, byte[] out, int w, int h) {
        Image.Plane[] p = img.getPlanes();
        ByteBuffer y = p[0].getBuffer(), u = p[1].getBuffer(), v = p[2].getBuffer();
        int yRow = p[0].getRowStride();
        if (yRow == w) { y.get(out, 0, w * h); }
        else for (int r = 0; r < h; r++) { y.position(r * yRow); y.get(out, r * w, w); }
        int uvRow = p[2].getRowStride(), uvPix = p[2].getPixelStride(), off = w * h;
        // fast path: semi-planar VU layout (Qualcomm), V plane already holds VUVU...
        if (uvPix == 2 && uvRow == w && v.remaining() >= w * h / 2 - 1) {
            v.get(out, off, w * h / 2 - 1);
            out[off + w * h / 2 - 1] = u.get(u.remaining() - 1);
            return;
        }
        int uRow = p[1].getRowStride(), uPix = p[1].getPixelStride();
        for (int r = 0; r < h / 2; r++)
            for (int c = 0; c < w / 2; c++) {
                out[off++] = v.get(r * uvRow + c * uvPix);
                out[off++] = u.get(r * uRow + c * uPix);
            }
    }

    /** Waits for a frame newer than {@code after}; returns {seq, jpeg, crop "x,y,w,h"} or null on timeout. */
    Object[] nextFrame(long after, long timeoutMs) throws InterruptedException {
        long end = System.currentTimeMillis() + timeoutMs;
        synchronized (frameLock) {
            while (frameSeq <= after || frame == null) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) return null;
                frameLock.wait(left);
            }
            return new Object[]{frameSeq, frame, frameCrop};
        }
    }

    // ---------------------------------------------------------------- photo
    File takePhoto() throws Exception {
        if (photoFuture != null && !photoFuture.isDone()) throw new IllegalStateException("busy");
        MEDIA_DIR.mkdirs();
        photoTarget = uniqueFile(stamp(), ".jpg");
        CompletableFuture<File> f = new CompletableFuture<>();
        photoFuture = f;
        h.post(() -> {
            try {
                CaptureRequest.Builder b = build(CameraDevice.TEMPLATE_STILL_CAPTURE);
                b.addTarget(photoReader.getSurface());
                b.set(CaptureRequest.JPEG_QUALITY, (byte) 95);
                b.set(CaptureRequest.JPEG_ORIENTATION, 0);
                b.set(CaptureRequest.NOISE_REDUCTION_MODE, CaptureRequest.NOISE_REDUCTION_MODE_HIGH_QUALITY);
                b.set(CaptureRequest.EDGE_MODE, CaptureRequest.EDGE_MODE_HIGH_QUALITY);
                session.capture(b.build(), resultCb, h);
            } catch (Exception e) { f.completeExceptionally(e); }
        });
        return f.get(15, TimeUnit.SECONDS);
    }

    private void onPhoto(ImageReader r) {
        Image img = r.acquireNextImage();
        if (img == null) return;
        ByteBuffer b = img.getPlanes()[0].getBuffer();
        byte[] data = new byte[b.remaining()]; b.get(data); img.close();
        final File target = photoTarget; final CompletableFuture<File> f = photoFuture;
        ioExec.execute(() -> {
            try (FileOutputStream o = new FileOutputStream(target)) { o.write(data); if (f != null) f.complete(target); }
            catch (Exception e) { if (f != null) f.completeExceptionally(e); }
        });
    }

    // ---------------------------------------------------------------- recording (H.264 into MP4, no audio)
    private void setupEncoder() {
        try {
            MediaFormat fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, videoSize.getWidth(), videoSize.getHeight());
            fmt.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            fmt.setInteger(MediaFormat.KEY_BIT_RATE, 20_000_000);
            fmt.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
            fmt.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
            encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            encoder.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            encoderSurface = encoder.createInputSurface();
            encoder.start();
            drainThread = new Thread(this::drainLoop, "enc-drain");
            drainThread.start();
        } catch (Exception e) { Log.e(TAG, "encoder setup failed", e); releaseEncoder(); }
    }

    private void releaseEncoder() {
        MediaCodec e = encoder; encoder = null;
        if (drainThread != null) { drainThread.interrupt(); drainThread = null; }
        if (e != null) { try { e.stop(); } catch (Exception ignored) { } e.release(); }
        if (encoderSurface != null) { encoderSurface.release(); encoderSurface = null; }
        encFormat = null;
    }

    private void drainLoop() {
        MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
        MediaCodec e = encoder;
        while (!Thread.currentThread().isInterrupted() && e != null) {
            int idx;
            try { idx = e.dequeueOutputBuffer(bi, 100_000); } catch (Exception ex) { return; }
            if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) { encFormat = e.getOutputFormat(); continue; }
            if (idx < 0) continue;
            try {
                synchronized (recLock) {
                    boolean config = (bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                    boolean key = (bi.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                    if (recording && muxer != null && !config && bi.size > 0) {
                        if (muxTrack < 0 && encFormat != null) { muxTrack = muxer.addTrack(encFormat); muxer.start(); }
                        if (muxTrack >= 0 && (gotKey || key)) {
                            gotKey = true;
                            if (recPts0 < 0) recPts0 = bi.presentationTimeUs;
                            ByteBuffer ob = e.getOutputBuffer(idx);
                            MediaCodec.BufferInfo w = new MediaCodec.BufferInfo();
                            w.set(bi.offset, bi.size, bi.presentationTimeUs - recPts0, bi.flags);
                            muxer.writeSampleData(muxTrack, ob, w);
                        }
                    }
                }
            } catch (Exception ex) { Log.e(TAG, "mux", ex); }
            try { e.releaseOutputBuffer(idx, false); } catch (Exception ex) { return; }
        }
    }

    File startRecording() throws Exception {
        if (encoder == null) throw new IllegalStateException("recording not supported");
        synchronized (recLock) {
            if (recording) return recFile;
            MEDIA_DIR.mkdirs();
            recFile = uniqueFile(stamp(), ".mp4");
            muxer = new MediaMuxer(recFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            muxTrack = -1; recPts0 = -1; gotKey = false; recording = true; recSince = System.currentTimeMillis();
        }
        android.os.Bundle p = new android.os.Bundle(); p.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        encoder.setParameters(p);
        h.post(this::applyNow);
        return recFile;
    }

    File stopRecording() {
        File f = recFile;
        h.post(this::stopRecordingInternal);
        try { Thread.sleep(400); } catch (InterruptedException ignored) { }
        return f;
    }

    private void stopRecordingInternal() {
        if (!recording) return;
        recording = false;
        applyNow();                                      // stop feeding the encoder
        h.postDelayed(() -> {
            synchronized (recLock) {
                try { if (muxer != null) { if (muxTrack >= 0) muxer.stop(); muxer.release(); } } catch (Exception e) { Log.e(TAG, "muxer stop", e); }
                if (muxTrack < 0 && recFile != null) recFile.delete();   // nothing was written
                muxer = null; muxTrack = -1; recSince = 0;
            }
        }, 300);
    }

    boolean isRecording() { return recording; }

    // ---------------------------------------------------------------- defaults
    void saveDefaults() { prefs.edit().putString("defaults", s.toJson().toString()).apply(); }
    Settings defaults() { String d = prefs.getString("defaults", null); return d == null ? new Settings() : Settings.fromJson(d); }

    // ---------------------------------------------------------------- status
    JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("settings", s.toJson());
        JSONObject live = new JSONObject();
        boolean fresh = System.nanoTime() - lastFrameNs < 2_000_000_000L;
        live.put("fps", fresh ? Math.round(fps * 10) / 10.0 : 0).put("exp", liveExp).put("iso", liveIso).put("focus", liveFocus)
            .put("frameDuration", liveFrameDur)
            .put("crop", new JSONArray(Arrays.asList(liveCrop[0], liveCrop[1], liveCrop[2], liveCrop[3]))).put("afState", afState).put("clients", streamClients.get());
        o.put("live", live);
        o.put("recording", recording).put("recSince", recSince);
        o.put("error", error == null ? JSONObject.NULL : error);
        if (ch != null) {
            JSONObject c = new JSONObject();
            c.put("minFocus", minFocus());
            Range<Integer> iso = ch.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE);
            Range<Long> exp = ch.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE);
            Range<Float> z = ch.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
            Range<Integer> ev = ch.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
            c.put("iso", new JSONArray(Arrays.asList(iso.getLower(), iso.getUpper())));
            c.put("exp", new JSONArray(Arrays.asList(exp.getLower(), exp.getUpper())));
            c.put("zoom", new JSONArray(Arrays.asList(z.getLower(), Math.min(10f, z.getUpper()))));
            c.put("freeCrop", freeCrop == null ? JSONObject.NULL : freeCrop);
            c.put("ev", new JSONArray(Arrays.asList(ev.getLower(), ev.getUpper())));
            c.put("evStep", ch.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP).floatValue());
            c.put("awb", new JSONArray(Arrays.asList("auto", "incandescent", "fluorescent", "warm-fluorescent", "daylight", "cloudy-daylight", "twilight", "shade")));
            JSONArray ps = new JSONArray();
            StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            for (Size sz : map.getOutputSizes(ImageFormat.YUV_420_888))
                if (sz.getWidth() * 3 == sz.getHeight() * 4 && sz.getWidth() <= 1920 && sz.getWidth() >= 640) ps.put(sz.getWidth() + "x" + sz.getHeight());
            c.put("previewSizes", ps);
            c.put("preview", previewSize.getWidth() + "x" + previewSize.getHeight());
            c.put("photo", photoSize.getWidth() + "x" + photoSize.getHeight());
            c.put("video", encoder == null ? JSONObject.NULL : videoSize.getWidth() + "x" + videoSize.getHeight());
            o.put("caps", c);
        }
        return o;
    }

    // ---------------------------------------------------------------- helpers
    static Settings copy(Settings a) { return Settings.fromJson(a.toJson().toString()); }
    private float minFocus() { Float f = ch.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE); return f == null ? 0f : f; }
    private static float clamp(float v, float lo, float hi) { return Math.max(lo, Math.min(hi, v)); }
    private static int awbMode(String m) {
        switch (m) {
            case "incandescent": return CaptureRequest.CONTROL_AWB_MODE_INCANDESCENT;
            case "fluorescent": return CaptureRequest.CONTROL_AWB_MODE_FLUORESCENT;
            case "warm-fluorescent": return CaptureRequest.CONTROL_AWB_MODE_WARM_FLUORESCENT;
            case "daylight": return CaptureRequest.CONTROL_AWB_MODE_DAYLIGHT;
            case "cloudy-daylight": return CaptureRequest.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT;
            case "twilight": return CaptureRequest.CONTROL_AWB_MODE_TWILIGHT;
            case "shade": return CaptureRequest.CONTROL_AWB_MODE_SHADE;
            default: return CaptureRequest.CONTROL_AWB_MODE_AUTO;
        }
    }
    private static Size parseSize(String s, int w, int h) {
        try { String[] p = s.split("x"); return new Size(Integer.parseInt(p[0]), Integer.parseInt(p[1])); } catch (Exception e) { return new Size(w, h); }
    }
    /** Supported size closest to the wanted one with the same aspect ratio (or the closest overall). */
    private static Size pick(Size[] sizes, Size want) {
        Size best = null; long bd = Long.MAX_VALUE;
        for (Size z : sizes) {
            boolean sameAspect = (long) z.getWidth() * want.getHeight() == (long) z.getHeight() * want.getWidth();
            long d = Math.abs((long) z.getWidth() * z.getHeight() - (long) want.getWidth() * want.getHeight()) + (sameAspect ? 0 : 1L << 40);
            if (d < bd) { bd = d; best = z; }
        }
        return best;
    }
    private static Size largest(Size[] sizes) {
        Size best = sizes[0];
        for (Size z : sizes) if ((long) z.getWidth() * z.getHeight() > (long) best.getWidth() * best.getHeight()) best = z;
        return best;
    }
    private static String stamp() { return new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date()); }
    private static File uniqueFile(String base, String ext) {
        File f = new File(MEDIA_DIR, base + ext);
        for (int i = 2; f.exists(); i++) f = new File(MEDIA_DIR, base + "-" + i + ext);
        return f;
    }
}
