package com.homelab.microscope;

import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Minimal HTTP/1.1 server for the microscope API (port 8080, CORS open, Connection: close).
 *
 *   GET  /api/status                 settings, capabilities, live values, recording state
 *   GET  /api/set?key=value&...      change settings (af, focus, ae, iso, exp, ev, awb, awbLock, zoom, cx, cy, torch, quality, preview, nr, edge)
 *   GET  /api/af                     one autofocus scan, then manual focus at the found distance
 *   POST /api/photo                  full-resolution JPEG into /sdcard/Microscope
 *   POST /api/record?action=start|stop
 *   GET  /api/defaults?action=save|load|get
 *   GET  /stream.mjpg                MJPEG; every client only ever gets the newest frame (no queue, no lag)
 *   GET  /frame.jpg                  newest preview frame
 */
public final class Http {
    private final Cam cam;
    private final GPhotos gp;
    private final int port;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private ServerSocket ss;
    private volatile boolean running;

    Http(Cam c, GPhotos g, int port) { cam = c; gp = g; this.port = port; }

    void start() {
        running = true;
        new Thread(() -> {
            while (running) {
                try {
                    ss = new ServerSocket();
                    ss.setReuseAddress(true);
                    ss.bind(new InetSocketAddress(port));
                    while (running) { Socket s = ss.accept(); pool.execute(() -> handle(s)); }
                } catch (Exception e) {
                    Log.e(Cam.TAG, "http server", e);
                    try { Thread.sleep(2000); } catch (InterruptedException ignored) { }
                }
            }
        }, "http").start();
    }

    void stop() { running = false; try { if (ss != null) ss.close(); } catch (Exception ignored) { } }

    private void handle(Socket s) {
        try {
            s.setTcpNoDelay(true);
            s.setSoTimeout(15000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            String line = readLine(in);
            if (line == null) { s.close(); return; }
            String[] rl = line.split(" ");
            String method = rl[0], target = rl.length > 1 ? rl[1] : "/";
            int contentLength = 0;
            for (String hl; (hl = readLine(in)) != null && !hl.isEmpty(); ) {
                int c = hl.indexOf(':');
                if (c > 0 && hl.substring(0, c).trim().equalsIgnoreCase("content-length")) contentLength = Integer.parseInt(hl.substring(c + 1).trim());
            }
            if (contentLength > 0 && contentLength < 65536) in.skip(contentLength);
            String path = target, query = "";
            int q = target.indexOf('?');
            if (q >= 0) { path = target.substring(0, q); query = target.substring(q + 1); }
            Map<String, String> args = parseQuery(query);
            OutputStream out = s.getOutputStream();

            if (method.equals("OPTIONS")) { send(out, 204, "text/plain", new byte[0]); s.close(); return; }
            switch (path) {
                case "/stream.mjpg":
                case "/video":             // old IP Webcam URL, kept so old pages / VLC bookmarks keep working
                    stream(s, out); return;
                case "/frame.jpg":
                case "/shot.jpg": {
                    cam.lastFrameRequest = System.currentTimeMillis();
                    Object[] f = cam.nextFrame(-1, 3000);
                    if (f == null) send(out, 503, "text/plain", "no frame".getBytes());
                    else send(out, 200, "image/jpeg", (byte[]) f[1], "no-store", "X-Crop: " + f[2] + "\r\nAccess-Control-Expose-Headers: X-Crop\r\n");
                    break;
                }
                case "/api/status": json(out, 200, cam.status()); break;
                // Google Photos upload (album created by this app)
                case "/api/gphotos/status": json(out, 200, gp.status()); break;
                case "/api/gphotos/config":
                    gp.configure(args.getOrDefault("clientId", ""), args.getOrDefault("clientSecret", "")); json(out, 200, ok()); break;
                case "/api/gphotos/authurl": json(out, 200, ok().put("url", gp.authUrl())); break;
                case "/api/gphotos/finish": gp.finishAuth(args.getOrDefault("url", "")); json(out, 200, ok().put("status", gp.status())); break;
                case "/api/gphotos/enable": gp.setEnabled(!"0".equals(args.getOrDefault("on", "1"))); json(out, 200, ok()); break;
                case "/api/gphotos/existing": json(out, 200, ok().put("queued", gp.uploadExisting())); break;
                case "/api/gphotos/disconnect": gp.disconnect(); json(out, 200, ok()); break;
                case "/api/gphotos/album": gp.setAlbumTitle(args.getOrDefault("title", "")); json(out, 200, ok().put("status", gp.status())); break;
                case "/api/gphotos/local": json(out, 200, ok().put("files", gp.localStates())); break;
                case "/api/gphotos/items": json(out, 200, ok().put("items", gp.items("1".equals(args.get("refresh"))))); break;
                case "/api/gphotos/restore": json(out, 200, ok().put("name", gp.restore(args.getOrDefault("id", "")))); break;
                case "/api/thumb": {
                    byte[] t = thumb(args.getOrDefault("name", ""));
                    if (t == null) send(out, 404, "text/plain", "no such file".getBytes());
                    else send(out, 200, "image/jpeg", t, "public, max-age=31536000, immutable");
                    break;
                }
                case "/api/set": json(out, 200, set(args)); break;
                case "/api/af": cam.autofocus(); json(out, 200, ok()); break;
                case "/api/photo": {
                    File f = cam.takePhoto();
                    gp.kick();
                    json(out, 200, ok().put("name", f.getName()).put("size", f.length()));
                    break;
                }
                case "/api/record": {
                    String a = args.getOrDefault("action", "status");
                    if (a.equals("start")) { File f = cam.startRecording(); json(out, 200, ok().put("name", f.getName()).put("since", cam.recSince / 1000)); }
                    else if (a.equals("stop")) { File f = cam.stopRecording(); gp.kick(); json(out, 200, ok().put("name", f == null ? "" : f.getName())); }
                    else json(out, 200, new JSONObject().put("recording", cam.isRecording()).put("since", cam.recSince / 1000));
                    break;
                }
                case "/api/defaults": {
                    String a = args.getOrDefault("action", "get");
                    if (a.equals("save")) { cam.saveDefaults(); json(out, 200, ok()); }
                    else if (a.equals("load")) { cam.update(cam.defaults()); json(out, 200, ok().put("settings", cam.defaults().toJson())); }
                    else json(out, 200, cam.defaults().toJson());
                    break;
                }
                default: send(out, 404, "text/plain", "not found".getBytes());
            }
            s.close();
        } catch (Exception e) {
            try {
                OutputStream out = s.getOutputStream();
                json(out, 500, new JSONObject().put("ok", false).put("error", String.valueOf(e.getMessage())));
                s.close();
            } catch (Exception ignored) { }
        }
    }

    private JSONObject set(Map<String, String> a) throws Exception {
        Cam.Settings n = Cam.copy(cam.s);
        for (Map.Entry<String, String> e : a.entrySet()) {
            String v = e.getValue();
            switch (e.getKey()) {
                case "af": n.af = v; break;
                case "focus": n.focus = Float.parseFloat(v); n.af = "manual"; break;
                case "ae": n.ae = v; break;
                case "iso": n.iso = Integer.parseInt(v); break;
                case "exp": n.exp = Long.parseLong(v); break;
                case "ev": n.ev = Integer.parseInt(v); break;
                case "awb": n.awb = v; break;
                case "awbLock": n.awbLock = v.equals("1") || v.equals("true") || v.equals("on"); break;
                case "zoom": n.zoom = Float.parseFloat(v); break;
                case "cx": n.cx = Math.max(0f, Math.min(1f, Float.parseFloat(v))); break;
                case "cy": n.cy = Math.max(0f, Math.min(1f, Float.parseFloat(v))); break;
                case "torch": n.torch = v.equals("1") || v.equals("true") || v.equals("on"); break;
                case "quality": n.quality = Math.max(10, Math.min(100, Integer.parseInt(v))); break;
                case "preview": n.preview = v; break;
                case "nr": n.nr = v; break;
                case "edge": n.edge = v; break;
                default: break;
            }
        }
        cam.update(n);
        return ok().put("settings", n.toJson());
    }

    /** MJPEG: wait for a frame newer than the last one sent, write it, repeat. A slow client simply skips frames. */
    private void stream(Socket s, OutputStream out) throws Exception {
        s.setSendBufferSize(256 * 1024);
        s.setSoTimeout(0);
        String b = "frame";
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=" + b +
                "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n").getBytes());
        cam.streamClients.incrementAndGet();
        try {
            long seq = -1;
            while (true) {
                Object[] f = cam.nextFrame(seq, 5000);
                if (f == null) continue;
                seq = (Long) f[0];
                byte[] jpg = (byte[]) f[1];
                // X-Crop: the part of the un-zoomed sensor frame this picture shows (x, y, w, h in 0..1)
                out.write(("--" + b + "\r\nContent-Type: image/jpeg\r\nX-Crop: " + f[2] + "\r\nContent-Length: " + jpg.length + "\r\n\r\n").getBytes());
                out.write(jpg);
                out.write("\r\n".getBytes());
                out.flush();
            }
        } catch (Exception ignored) {
        } finally {
            cam.streamClients.decrementAndGet();
            try { s.close(); } catch (Exception ignored) { }
        }
    }

    /** ~480 px JPEG thumbnail of a photo or video in /sdcard/Microscope, cached in .thumbs/ (made once per file). */
    private static final Object thumbLock = new Object();
    private static byte[] thumb(String name) throws Exception {
        if (!name.matches("[0-9A-Za-z_.-]+\\.(jpg|mp4)") || name.startsWith(".")) return null;
        File src = new File(Cam.MEDIA_DIR, name);
        if (!src.isFile()) return null;
        File dir = new File(Cam.MEDIA_DIR, ".thumbs"), t = new File(dir, name + ".jpg");
        synchronized (thumbLock) {
            if (!t.isFile() || t.lastModified() < src.lastModified()) {
                dir.mkdirs();
                android.graphics.Bitmap bm;
                if (name.endsWith(".mp4")) {
                    android.media.MediaMetadataRetriever r = new android.media.MediaMetadataRetriever();
                    try { r.setDataSource(src.getAbsolutePath()); bm = r.getFrameAtTime(500_000, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC); }
                    finally { r.release(); }
                } else {
                    android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
                    o.inJustDecodeBounds = true; android.graphics.BitmapFactory.decodeFile(src.getAbsolutePath(), o);
                    int sample = 1; while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 480) sample *= 2;
                    o.inJustDecodeBounds = false; o.inSampleSize = sample;
                    bm = android.graphics.BitmapFactory.decodeFile(src.getAbsolutePath(), o);
                }
                if (bm == null) return null;
                float k = 480f / Math.max(bm.getWidth(), bm.getHeight());
                if (k < 1f) { android.graphics.Bitmap s2 = android.graphics.Bitmap.createScaledBitmap(bm, Math.round(bm.getWidth() * k), Math.round(bm.getHeight() * k), true); bm.recycle(); bm = s2; }
                try (java.io.FileOutputStream o = new java.io.FileOutputStream(t)) { bm.compress(android.graphics.Bitmap.CompressFormat.JPEG, 78, o); }
                bm.recycle();
            }
            return java.nio.file.Files.readAllBytes(t.toPath());
        }
    }

    // ---------------------------------------------------------------- helpers
    private static JSONObject ok() throws Exception { return new JSONObject().put("ok", true); }

    private static void json(OutputStream out, int code, JSONObject o) throws Exception {
        send(out, code, "application/json", o.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void send(OutputStream out, int code, String type, byte[] body) throws Exception {
        send(out, code, type, body, "no-store");
    }

    private static void send(OutputStream out, int code, String type, byte[] body, String cache) throws Exception {
        send(out, code, type, body, cache, "");
    }

    private static void send(OutputStream out, int code, String type, byte[] body, String cache, String extra) throws Exception {
        String reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 404 ? "Not Found" : code == 503 ? "Service Unavailable" : "Error";
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: " + type + "\r\nContent-Length: " + body.length +
                "\r\nCache-Control: " + cache + "\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: *\r\n" + extra + "Connection: close\r\n\r\n").getBytes());
        out.write(body);
        out.flush();
    }

    private static String readLine(InputStream in) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (int c; (c = in.read()) != -1; ) {
            if (c == '\n') return sb.toString();
            if (c != '\r') sb.append((char) c);
            if (sb.length() > 8192) return null;
        }
        return sb.length() == 0 ? null : sb.toString();
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> m = new HashMap<>();
        if (q.isEmpty()) return m;
        for (String p : q.split("&")) {
            int e = p.indexOf('=');
            try {
                if (e < 0) m.put(URLDecoder.decode(p, "UTF-8"), "");
                else m.put(URLDecoder.decode(p.substring(0, e), "UTF-8"), URLDecoder.decode(p.substring(e + 1), "UTF-8"));
            } catch (Exception ignored) { }
        }
        return m;
    }
}
