package com.homelab.microscope;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Starts the camera service (it must be started while the app is in the foreground to keep camera access)
 * and shows the microscope web UI full screen. The UI itself is served on port 80 by the Magisk module.
 */
public final class MainActivity extends Activity {
    private static final String UI = "http://127.0.0.1/";
    private WebView web;
    private final Handler h = new Handler(Looper.getMainLooper());

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        Intent svc = new Intent(this, CamService.class);
        svc.putExtra("boot", getIntent().getBooleanExtra("boot", false));
        startForegroundService(svc);

        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setCacheMode(WebSettings.LOAD_NO_CACHE);
        web.setWebViewClient(new WebViewClient() {
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) h.postDelayed(() -> v.loadUrl(UI), 3000);   // UI server not up yet
            }
        });
        setContentView(web);
        h.postDelayed(() -> web.loadUrl(UI), 1500);
    }

    @Override protected void onResume() {
        super.onResume();
        View d = getWindow().getDecorView();
        WindowInsetsController c = d.getWindowInsetsController();
        if (c != null) {
            c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
            c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }
        web.onResume();
    }

    @Override protected void onPause() { web.onPause(); super.onPause(); }

    @Override public void onBackPressed() { /* kiosk: stay in the UI */ }
}
