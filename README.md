# OnePlus 9 Wi-Fi microscope camera

A rooted OnePlus 9 (LE2115, OxygenOS 14) turned into a self-contained Wi-Fi microscope camera.
Everything runs on the phone: camera app, API, web UI and media storage.

## Parts

| Path | What |
|---|---|
| `app/` | **Microscope** camera app (`com.homelab.microscope`): Camera2, one fixed capture session (YUV preview -> MJPEG, JPEG 4000x3000 photos, H.264 1440x1080 recording), HTTP API on port 8080, full-screen WebView showing the HUD on the phone. Built without Gradle: `app/build.sh` |
| `magisk-modules/microscope/` | Magisk module: starts the app, watchdog, LAN-only firewall for the app, round HUD web UI on port 80 (busybox httpd) + media/status CGI helpers |
| `magisk-modules/chglimit/` | Magisk module: keeps the battery between 55 and 60 % for 24/7 operation |
| `magisk-modules/ipwebcam-autostart/` | Earlier IP Webcam autostart module (no longer installed) |
| `debloat/` | Package removal list, apply/restore scripts, radio settings |
| `tools/remote_payload.py` | Extract partitions from a remote Android OTA zip with HTTP range requests |
| `tools/deploy-www.sh`, `tools/restart-httpd.sh` | UI deploy helpers (run on the phone as root) |

## Camera API (port 8080)

- `GET /api/status` - settings, capabilities, live exposure/ISO/focus/AF state/fps, recording state
- `GET /api/set?af=&focus=&ae=&iso=&exp=&ev=&awb=&awbLock=&zoom=&torch=&quality=&preview=&nr=&edge=`
- `GET /api/af` - one autofocus scan, then manual focus at the found distance
- `POST /api/photo`, `POST /api/record?action=start|stop` - files go to `/sdcard/Microscope`
- `GET /api/defaults?action=save|load|get`
- `GET /stream.mjpg` (every client only gets the newest frame), `GET /frame.jpg`

## Build

```sh
app/build.sh          # needs /opt/android-sdk (platform 34, build-tools 35) and JDK 21
adb install -r app/build/microscope.apk
```
