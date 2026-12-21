#!/system/bin/sh
# Microscope appliance supervisor (Magisk late_start service, runs as root).
# Camera + API: app com.homelab.microscope (port 8080). Web UI: busybox httpd on port 80 (this module's www/).
MOD=${0%/*}
PKG=com.homelab.microscope
DATA=/data/adb/microscope
PHOTOS=/data/media/0/Microscope
BB=/data/adb/magisk/busybox
LOG=$DATA/microscope.log
mkdir -p $DATA $PHOTOS
log(){ echo "$(date '+%F %T') $*" >> "$LOG"; [ $(wc -c < "$LOG") -gt 100000 ] && tail -n 300 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; }
listening(){ grep -qiE ":$(printf %04X $1) .* 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; }

# The camera app needs no internet at all: allow loopback + LAN only.
lan_only(){
  U=$(stat -c %u /data/data/$PKG 2>/dev/null); [ -n "$U" ] || return
  for t in iptables ip6tables; do $t -N camlan 2>/dev/null; $t -F camlan; done
  iptables -A camlan -d 127.0.0.0/8 -j RETURN
  iptables -A camlan -d 192.168.42.0/24 -j RETURN
  iptables -A camlan -j REJECT
  ip6tables -A camlan -d ::1/128 -j RETURN
  ip6tables -A camlan -d fe80::/10 -j RETURN
  ip6tables -A camlan -d fc00::/7 -j RETURN
  ip6tables -A camlan -j REJECT
  for t in iptables ip6tables; do
    $t -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null || $t -I OUTPUT -m owner --uid-owner $U -j camlan
  done
  log "lan-only firewall for uid $U"
}
fw_ok(){ U=$(stat -c %u /data/data/$PKG 2>/dev/null); iptables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null && ip6tables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null; }

# The camera service must be started from the foreground activity (Android 14 while-in-use camera rule),
# so start the activity; it shows the UI on the phone and starts the service. $1 = extra "boot" flag.
start_cam(){
  pm grant $PKG android.permission.CAMERA 2>/dev/null; pm grant $PKG android.permission.POST_NOTIFICATIONS 2>/dev/null
  appops set $PKG MANAGE_EXTERNAL_STORAGE allow
  dumpsys deviceidle whitelist +$PKG >/dev/null
  input keyevent KEYCODE_WAKEUP
  am start -n $PKG/.MainActivity --ez boot ${1:-false} >/dev/null 2>&1
  i=0; while ! listening 8080 && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done
}

start_ui(){
  ln -sfn $PHOTOS $MOD/www/photos
  $BB httpd -p 80 -h $MOD/www -c $MOD/httpd.conf && log "web UI started on :80"
}

until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 5; done
lan_only
start_ui
sleep 10
log "boot: starting $PKG"
start_cam true
if listening 8080; then log "camera API up on :8080"; else log "camera API did not come up"; fi
n=0
while true; do
  sleep 10; n=$((n+1))
  if ! listening 8080; then log "camera API down -> restart app"; am force-stop $PKG; sleep 2; start_cam false; fi
  [ $((n % 6)) = 0 ] || continue
  fw_ok || { log "firewall rules missing -> re-apply"; lan_only; }
  listening 80 || { log "web UI not listening -> restart"; start_ui; }
done
