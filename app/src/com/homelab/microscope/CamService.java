package com.homelab.microscope;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.IBinder;
import android.os.PowerManager;

/** Foreground service that owns the camera and the HTTP API, so both keep running with the screen off. */
public final class CamService extends Service {
    static volatile boolean running = false;
    private Cam cam;
    private Http http;
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("cam", "Microscope camera", NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(this, "cam")
                .setContentTitle("Microscope")
                .setContentText("Camera API on port 8080")
                .setSmallIcon(android.R.drawable.ic_menu_camera)
                .setOngoing(true)
                .build();
        startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA);

        wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "microscope:cam");
        wake.acquire();
        wifi = getSystemService(WifiManager.class).createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "microscope:wifi");
        wifi.acquire();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (cam == null) {
            boolean boot = intent != null && intent.getBooleanExtra("boot", false);
            cam = new Cam(this);
            cam.start(boot);
            http = new Http(cam, new GPhotos(this), 8080);
            http.start();
            running = true;
        }
        return START_STICKY;
    }

    @Override public void onDestroy() {
        running = false;
        if (http != null) http.stop();
        if (cam != null) cam.stop();
        if (wake != null && wake.isHeld()) wake.release();
        if (wifi != null && wifi.isHeld()) wifi.release();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent i) { return null; }
}
