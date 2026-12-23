package com.homelab.microscope;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Uploads new photos/videos from /sdcard/Microscope into a Google Photos album created by this app
 * (Photos Library API, scopes appendonly + readonly.appcreateddata - since 2025 apps may only add to and read back
 * albums/media they created themselves).
 *
 * OAuth: the owner's own "Desktop app" OAuth client, loopback redirect http://127.0.0.1:53682/ with PKCE. Google
 * refuses sign-in inside WebViews, so the consent runs in any normal browser; the owner pastes the redirected
 * address back into the UI and we exchange the code for a refresh token here.
 */
public final class GPhotos {
    static final String REDIRECT = "http://127.0.0.1:53682/";
    // add media + create albums, and read back ONLY what this app created (the album "Microscope" and its uploads)
    static final String SCOPE = "https://www.googleapis.com/auth/photoslibrary.appendonly https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata";
    static final String READ_SCOPE = "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata";
    private static final String API = "https://photoslibrary.googleapis.com/v1/";

    private final SharedPreferences p;
    private final Object lock = new Object();
    private volatile String accessToken; private volatile long accessExpiry;
    private volatile String lastError = null; private volatile long lastUpload = 0; private volatile String lastFile = null;
    private volatile int queue = 0; private volatile boolean busy = false;
    private long backoffUntil = 0; private long backoffMs = 60_000;
    // album listing cache; baseUrls from Google are valid for ~60 min, so the cache lives 45 min at most
    private volatile JSONArray cloud = null; private volatile long cloudAt = 0;

    GPhotos(Context c) {
        p = c.getSharedPreferences("gphotos", Context.MODE_PRIVATE);
        Thread t = new Thread(this::loop, "gphotos");
        t.setDaemon(true);
        t.start();
    }

    // ---------------------------------------------------------------- config / auth
    JSONObject status() throws Exception {
        return new JSONObject()
                .put("configured", !p.getString("clientId", "").isEmpty())
                .put("connected", !p.getString("refresh", "").isEmpty())
                .put("enabled", p.getBoolean("enabled", true))
                .put("album", p.getString("albumTitle", "Microscope"))
                .put("albumUrl", p.getString("albumUrl", ""))
                .put("uploaded", uploaded().size())
                .put("canRead", p.getString("scope", "").contains(READ_SCOPE))
                .put("cloud", cloud == null ? JSONObject.NULL : cloud.length())
                .put("queue", queue).put("busy", busy)
                .put("lastUpload", lastUpload / 1000).put("lastFile", lastFile == null ? JSONObject.NULL : lastFile)
                .put("error", lastError == null ? JSONObject.NULL : lastError);
    }

    void configure(String clientId, String clientSecret) {
        p.edit().putString("clientId", clientId.trim()).putString("clientSecret", clientSecret.trim()).remove("refresh").remove("albumId").apply();
        accessToken = null; lastError = null;
    }

    String authUrl() throws Exception {
        String id = p.getString("clientId", "");
        if (id.isEmpty()) throw new IllegalStateException("client ID not set");
        byte[] r = new byte[48]; new SecureRandom().nextBytes(r);
        String verifier = b64(r);
        String challenge = b64(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        p.edit().putString("verifier", verifier).apply();
        return "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&access_type=offline&prompt=consent"
                + "&client_id=" + enc(id) + "&redirect_uri=" + enc(REDIRECT) + "&scope=" + enc(SCOPE)
                + "&code_challenge=" + challenge + "&code_challenge_method=S256";
    }

    /** Accepts the pasted redirect address (or just the code), exchanges it, creates the album. */
    void finishAuth(String pasted) throws Exception {
        String code = pasted.trim();
        int i = code.indexOf("code=");
        if (i >= 0) { code = code.substring(i + 5); int amp = code.indexOf('&'); if (amp >= 0) code = code.substring(0, amp); code = URLDecoder.decode(code, "UTF-8"); }
        if (code.isEmpty()) throw new IllegalArgumentException("no code in the pasted address");
        JSONObject t = postForm("https://oauth2.googleapis.com/token",
                "grant_type=authorization_code&code=" + enc(code) + "&redirect_uri=" + enc(REDIRECT)
                        + "&client_id=" + enc(p.getString("clientId", "")) + "&client_secret=" + enc(p.getString("clientSecret", ""))
                        + "&code_verifier=" + enc(p.getString("verifier", "")));
        String refresh = t.optString("refresh_token", "");
        if (refresh.isEmpty()) throw new IllegalStateException("Google returned no refresh token");
        accessToken = t.getString("access_token"); accessExpiry = System.currentTimeMillis() + t.optLong("expires_in", 3600) * 1000 - 60_000;
        // files already on the phone are skipped: only new captures are uploaded (button "upload existing" for the rest)
        Set<String> skip = new HashSet<>(Arrays.asList(mediaFiles())); skip.removeAll(uploaded());
        p.edit().putString("refresh", refresh).putString("scope", t.optString("scope", "")).putStringSet("skipped", skip).putBoolean("enabled", true).apply();
        cloud = null; cloudAt = 0;
        ensureAlbum();
        lastError = null;
    }

    /** Album title: used when the album is created; an existing app-created album is renamed (albums.patch). */
    void setAlbumTitle(String title) throws Exception {
        title = title.trim();
        if (title.isEmpty() || title.length() > 500) throw new IllegalArgumentException("album name must be 1-500 characters");
        String id = p.getString("albumId", "");
        if (!id.isEmpty() && !p.getString("refresh", "").isEmpty()) {
            HttpURLConnection c = open(API + "albums/" + id + "?updateMask=title", "POST");
            c.setRequestProperty("X-HTTP-Method-Override", "PATCH");      // HttpURLConnection has no PATCH
            c.setRequestProperty("Content-Type", "application/json");
            try (OutputStream o = c.getOutputStream()) { o.write(new JSONObject().put("title", title).toString().getBytes(StandardCharsets.UTF_8)); }
            read(c);
        }
        p.edit().putString("albumTitle", title).apply();
    }

    void disconnect() { p.edit().remove("refresh").remove("albumId").remove("albumUrl").remove("scope").apply(); accessToken = null; cloud = null; }
    void setEnabled(boolean on) { p.edit().putBoolean("enabled", on).apply(); kick(); }

    /** Queue every file on the phone that is not in the album (checked against the album listing when readable). */
    int uploadExisting() throws Exception {
        Set<String> inCloud = new HashSet<>();
        boolean canRead = p.getString("scope", "").contains(READ_SCOPE);
        if (canRead) { JSONArray a = items(true); for (int i = 0; i < a.length(); i++) inCloud.add(a.getJSONObject(i).optString("filename")); }
        Set<String> done = new HashSet<>(uploaded());
        int n = 0;
        for (String f : mediaFiles()) {
            if (canRead && inCloud.contains(f)) { done.add(f); continue; }
            if (!canRead && done.contains(f)) continue;
            done.remove(f); n++;
        }
        p.edit().putStringSet("uploaded", done).putStringSet("skipped", new HashSet<String>()).apply();
        kick();
        return n;
    }

    /** Album contents (only media this app uploaded). Cached; refresh=true forces a new listing. */
    JSONArray items(boolean refresh) throws Exception {
        if (p.getString("refresh", "").isEmpty()) throw new IllegalStateException("Google Photos is not connected");
        if (!refresh && cloud != null && System.currentTimeMillis() - cloudAt < 45 * 60_000L) return cloud;
        String albumId = ensureAlbum();
        JSONArray all = new JSONArray(); String page = "";
        do {
            JSONObject body = new JSONObject().put("albumId", albumId).put("pageSize", 100);
            if (!page.isEmpty()) body.put("pageToken", page);
            JSONObject r = postJson(API + "mediaItems:search", body);
            JSONArray m = r.optJSONArray("mediaItems");
            if (m != null) for (int i = 0; i < m.length(); i++) {
                JSONObject it = m.getJSONObject(i), md = it.optJSONObject("mediaMetadata");
                all.put(new JSONObject().put("id", it.getString("id")).put("filename", it.optString("filename"))
                        .put("mimeType", it.optString("mimeType")).put("baseUrl", it.optString("baseUrl"))
                        .put("productUrl", it.optString("productUrl"))
                        .put("creationTime", md == null ? "" : md.optString("creationTime")));
            }
            page = r.optString("nextPageToken", "");
        } while (!page.isEmpty());
        cloud = all; cloudAt = System.currentTimeMillis();
        return all;
    }

    /** Download an album item back into /sdcard/Microscope (original quality). */
    String restore(String id) throws Exception {
        JSONArray a = items(false);
        JSONObject it = null;
        for (int i = 0; i < a.length(); i++) if (a.getJSONObject(i).optString("id").equals(id)) it = a.getJSONObject(i);
        if (it == null) { a = items(true); for (int i = 0; i < a.length(); i++) if (a.getJSONObject(i).optString("id").equals(id)) it = a.getJSONObject(i); }
        if (it == null) throw new IllegalArgumentException("not in the album");
        String name = it.optString("filename");
        if (!name.matches("[0-9A-Za-z_.-]+\\.(jpg|mp4)") || name.startsWith(".")) throw new IllegalArgumentException("unsupported file name");
        File out = new File(Cam.MEDIA_DIR, name);
        if (out.exists()) throw new IllegalStateException("already on the phone");
        String url = it.optString("baseUrl") + (it.optString("mimeType").startsWith("video") ? "=dv" : "=d");
        File tmp = new File(Cam.MEDIA_DIR, "." + name + ".part");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(20_000); c.setReadTimeout(120_000);
        if (c.getResponseCode() != 200) throw new IllegalStateException("download HTTP " + c.getResponseCode());
        try (InputStream in = c.getInputStream(); OutputStream o = new java.io.FileOutputStream(tmp)) {
            byte[] b = new byte[256 * 1024]; for (int n; (n = in.read(b)) > 0; ) o.write(b, 0, n);
        }
        if (!tmp.renameTo(out)) throw new IllegalStateException("could not save");
        Set<String> done = new HashSet<>(uploaded()); done.add(name); p.edit().putStringSet("uploaded", done).apply();
        return name;
    }

    void kick() { synchronized (lock) { backoffUntil = 0; lock.notifyAll(); } }

    // ---------------------------------------------------------------- worker
    private void loop() {
        while (true) {
            try {
                synchronized (lock) { lock.wait(20_000); }
                if (p.getString("refresh", "").isEmpty() || !p.getBoolean("enabled", true)) { queue = 0; continue; }
                if (System.currentTimeMillis() < backoffUntil) continue;
                Set<String> done = uploaded(); done.addAll(skipped());
                String[] files = mediaFiles();
                int q = 0; for (String f : files) if (!done.contains(f)) q++;
                queue = q;
                for (String f : files) {
                    if (done.contains(f)) continue;
                    File file = new File(Cam.MEDIA_DIR, f);
                    if (System.currentTimeMillis() - file.lastModified() < 8000) continue;   // still being written
                    busy = true;
                    upload(file);
                    Set<String> d2 = new HashSet<>(uploaded()); d2.add(f);
                    p.edit().putStringSet("uploaded", d2).apply();
                    lastUpload = System.currentTimeMillis(); lastFile = f; lastError = null; backoffMs = 60_000; cloudAt = 0;
                    queue = Math.max(0, queue - 1);
                }
            } catch (Exception e) {
                lastError = String.valueOf(e.getMessage());
                Log.e(Cam.TAG, "gphotos", e);
                backoffUntil = System.currentTimeMillis() + backoffMs; backoffMs = Math.min(backoffMs * 2, 30 * 60_000L);
            } finally { busy = false; }
        }
    }

    private void upload(File f) throws Exception {
        String albumId = ensureAlbum();
        String mime = f.getName().endsWith(".mp4") ? "video/mp4" : "image/jpeg";
        HttpURLConnection c = open(API + "uploads", "POST");
        c.setRequestProperty("Content-Type", "application/octet-stream");
        c.setRequestProperty("X-Goog-Upload-Content-Type", mime);
        c.setRequestProperty("X-Goog-Upload-Protocol", "raw");
        c.setFixedLengthStreamingMode(f.length());
        try (OutputStream o = c.getOutputStream(); InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[256 * 1024]; for (int n; (n = in.read(buf)) > 0; ) o.write(buf, 0, n);
        }
        String token = new String(read(c), StandardCharsets.UTF_8).trim();
        JSONObject item = new JSONObject().put("description", "Microscope " + f.getName())
                .put("simpleMediaItem", new JSONObject().put("fileName", f.getName()).put("uploadToken", token));
        JSONObject res = postJson(API + "mediaItems:batchCreate",
                new JSONObject().put("albumId", albumId).put("newMediaItems", new JSONArray().put(item)));
        JSONObject r0 = res.getJSONArray("newMediaItemResults").getJSONObject(0);
        JSONObject st = r0.optJSONObject("status");
        if (st != null && st.optInt("code", 0) != 0 && !"Success".equalsIgnoreCase(st.optString("message")))
            throw new IllegalStateException("batchCreate: " + st.optString("message"));
    }

    private String ensureAlbum() throws Exception {
        String id = p.getString("albumId", "");
        if (!id.isEmpty()) return id;
        String title = p.getString("albumTitle", "Microscope");
        JSONObject a = postJson(API + "albums", new JSONObject().put("album", new JSONObject().put("title", title)));
        id = a.getString("id");
        p.edit().putString("albumId", id).putString("albumUrl", a.optString("productUrl", "")).apply();
        return id;
    }

    // ---------------------------------------------------------------- HTTP helpers
    private String token() throws Exception {
        if (accessToken != null && System.currentTimeMillis() < accessExpiry) return accessToken;
        JSONObject t = postForm("https://oauth2.googleapis.com/token",
                "grant_type=refresh_token&refresh_token=" + enc(p.getString("refresh", ""))
                        + "&client_id=" + enc(p.getString("clientId", "")) + "&client_secret=" + enc(p.getString("clientSecret", "")));
        accessToken = t.getString("access_token");
        accessExpiry = System.currentTimeMillis() + t.optLong("expires_in", 3600) * 1000 - 60_000;
        return accessToken;
    }

    private HttpURLConnection open(String url, String method) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod(method); c.setDoOutput(true); c.setConnectTimeout(20_000); c.setReadTimeout(120_000);
        c.setRequestProperty("Authorization", "Bearer " + token());
        return c;
    }

    private JSONObject postJson(String url, JSONObject body) throws Exception {
        HttpURLConnection c = open(url, "POST");
        c.setRequestProperty("Content-Type", "application/json");
        try (OutputStream o = c.getOutputStream()) { o.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
        return new JSONObject(new String(read(c), StandardCharsets.UTF_8));
    }

    private static JSONObject postForm(String url, String form) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST"); c.setDoOutput(true); c.setConnectTimeout(20_000); c.setReadTimeout(30_000);
        c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try (OutputStream o = c.getOutputStream()) { o.write(form.getBytes(StandardCharsets.UTF_8)); }
        return new JSONObject(new String(read(c), StandardCharsets.UTF_8));
    }

    private static byte[] read(HttpURLConnection c) throws Exception {
        int code = c.getResponseCode();
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        if (in != null) { byte[] b = new byte[16384]; for (int n; (n = in.read(b)) > 0; ) bo.write(b, 0, n); in.close(); }
        if (code >= 400) {
            String msg = bo.toString("UTF-8");
            try { JSONObject e = new JSONObject(msg); msg = e.has("error_description") ? e.getString("error_description") : e.optJSONObject("error") != null ? e.getJSONObject("error").optString("message", msg) : e.optString("error", msg); } catch (Exception ignored) { }
            throw new IllegalStateException("HTTP " + code + ": " + msg);
        }
        return bo.toByteArray();
    }

    // ---------------------------------------------------------------- files
    private Set<String> uploaded() { return new HashSet<>(p.getStringSet("uploaded", new HashSet<String>())); }
    private Set<String> skipped() { return new HashSet<>(p.getStringSet("skipped", new HashSet<String>())); }

    /** Per local file: cloud (in the album) | missing (uploaded, not in the album) | queued | skipped (before connecting). */
    JSONObject localStates() throws Exception {
        JSONObject o = new JSONObject();
        if (p.getString("refresh", "").isEmpty()) return o;
        Set<String> inCloud = new HashSet<>();
        boolean canRead = p.getString("scope", "").contains(READ_SCOPE);
        if (canRead) { JSONArray a = items(false); for (int i = 0; i < a.length(); i++) inCloud.add(a.getJSONObject(i).optString("filename")); }
        Set<String> up = uploaded(), sk = skipped();
        for (String f : mediaFiles())
            o.put(f, inCloud.contains(f) ? "cloud" : up.contains(f) ? (canRead ? "missing" : "cloud") : sk.contains(f) ? "skipped" : "queued");
        return o;
    }

    private static String[] mediaFiles() {
        String[] l = Cam.MEDIA_DIR.list((d, n) -> !n.startsWith(".") && (n.endsWith(".jpg") || n.endsWith(".mp4")));
        if (l == null) return new String[0];
        Arrays.sort(l);
        return l;
    }

    private static String enc(String s) throws Exception { return URLEncoder.encode(s, "UTF-8"); }
    private static String b64(byte[] b) { return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP); }
}
