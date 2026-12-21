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
 *   GET  /api/set?key=value&...      change settings (af, focus, ae, iso, exp, ev, awb, awbLock, zoom, torch, quality, preview, nr, edge)
 *   GET  /api/af                     one autofocus scan, then manual focus at the found distance
 *   POST /api/photo                  full-resolution JPEG into /sdcard/Microscope
 *   POST /api/record?action=start|stop
 *   GET  /api/defaults?action=save|load|get
 *   GET  /stream.mjpg                MJPEG; every client only ever gets the newest frame (no queue, no lag)
 *   GET  /frame.jpg                  newest preview frame
 */
public final class Http {
    private final Cam cam;
    private final int port;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private ServerSocket ss;
    private volatile boolean running;

    Http(Cam c, int port) { cam = c; this.port = port; }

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
                    else send(out, 200, "image/jpeg", (byte[]) f[1]);
                    break;
                }
                case "/api/status": json(out, 200, cam.status()); break;
                case "/api/set": json(out, 200, set(args)); break;
                case "/api/af": cam.autofocus(); json(out, 200, ok()); break;
                case "/api/photo": {
                    File f = cam.takePhoto();
                    json(out, 200, ok().put("name", f.getName()).put("size", f.length()));
                    break;
                }
                case "/api/record": {
                    String a = args.getOrDefault("action", "status");
                    if (a.equals("start")) { File f = cam.startRecording(); json(out, 200, ok().put("name", f.getName()).put("since", cam.recSince / 1000)); }
                    else if (a.equals("stop")) { File f = cam.stopRecording(); json(out, 200, ok().put("name", f == null ? "" : f.getName())); }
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
                out.write(("--" + b + "\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpg.length + "\r\n\r\n").getBytes());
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

    // ---------------------------------------------------------------- helpers
    private static JSONObject ok() throws Exception { return new JSONObject().put("ok", true); }

    private static void json(OutputStream out, int code, JSONObject o) throws Exception {
        send(out, code, "application/json", o.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void send(OutputStream out, int code, String type, byte[] body) throws Exception {
        String reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 404 ? "Not Found" : code == 503 ? "Service Unavailable" : "Error";
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: " + type + "\r\nContent-Length: " + body.length +
                "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n").getBytes());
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
