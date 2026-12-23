# OnePlus 9 Wi-Fi microscope camera

A rooted OnePlus 9 (LE2115, OxygenOS 14) turned into a self-contained Wi-Fi microscope camera.
Everything runs on the phone: camera app, API, web UI and media storage.

> **Security:** the web UI (port 80) and the camera API (port 8080) have no login and no TLS. Anyone who can reach
> the phone can view the camera, change settings and delete files. Use it only on a trusted LAN and never forward
> these ports to the internet. The firewall rules in `magisk-modules/microscope/service.sh` are written for the
> `192.168.42.0/24` network: change it to yours before installing.

## Features

- Round HUD UI for phones and desktops: arc sliders for focus, exposure, ISO and zoom, tap on the picture to capture
- Zoom around the calibrated microscope circle, reticles, rotate / flip
- Gallery with photo / video filter, day groups and a zoomable viewer
- Optional automatic upload to a Google Photos album (your own OAuth desktop client, entered in the settings)
- Battery kept at 55-60 %; when the charger is unplugged a 60 s countdown starts, then the phone shuts down

## Parts

| Path | What |
|---|---|
| `app/` | **Microscope** camera app (`com.homelab.microscope`): Camera2, one fixed capture session (YUV preview -> MJPEG, JPEG 4000x3000 photos, H.264 1440x1080 recording), HTTP API on port 8080, full-screen WebView showing the HUD on the phone. Built without Gradle: `app/build.sh` |
| `magisk-modules/microscope/` | Magisk module: starts the app, watchdog, firewall (app: LAN and HTTPS only; adb over Wi-Fi: LAN only), power-loss shutdown, round HUD web UI on port 80 (busybox httpd) + media/status/power CGI helpers |
| `magisk-modules/chglimit/` | Magisk module: keeps the battery between 55 and 60 % for 24/7 operation |
| `magisk-modules/ipwebcam-autostart/` | Earlier IP Webcam autostart module (no longer installed) |
| `debloat/` | Package removal list, apply/restore scripts, radio settings |
| `tools/remote_payload.py` | Extract partitions from a remote Android OTA zip with HTTP range requests |
| `tools/deploy-www.sh`, `tools/restart-httpd.sh`, `tools/restart-supervisor.sh` | Deploy helpers (run on the phone as root) |

## Camera API (port 8080)

- `GET /api/status` - settings, capabilities, live exposure/ISO/focus/AF state/fps, recording state
- `GET /api/set?af=&focus=&ae=&iso=&exp=&ev=&awb=&awbLock=&zoom=&cx=&cy=&torch=&quality=&preview=&nr=&edge=`
- `GET /api/af` - one autofocus scan, then manual focus at the found distance
- `POST /api/photo`, `POST /api/record?action=start|stop` - files go to `/sdcard/Microscope`
- `GET /api/defaults?action=save|load|get`
- `GET /stream.mjpg` (every client only gets the newest frame), `GET /frame.jpg`; the `X-Crop` header
  tells which part of the sensor (x, y, w, h in 0..1) the frame shows
- `GET /api/thumb?name=` - cached gallery thumbnail
- `/api/gphotos/...` - Google Photos connection, upload and album (see `Http.java`)

## Build

```sh
app/build.sh          # needs /opt/android-sdk (platform 34, build-tools 35) and JDK 21
adb install -r app/build/microscope.apk
```
