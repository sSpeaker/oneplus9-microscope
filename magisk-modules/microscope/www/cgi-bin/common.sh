BB=/data/adb/magisk/busybox
PHOTOS=/data/media/0/Microscope
TMPV=/data/media/0/Android/data/com.pas.webcam/files/tmp_videos
DATA=/data/adb/microscope
json(){ printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n'; }
qs(){ echo "$QUERY_STRING" | tr '&' '\n' | grep "^$1=" | head -1 | cut -d= -f2- | $BB sed 's/%20/ /g;s/%2C/,/gi;s/%3A/:/gi'; }
