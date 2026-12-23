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

# adb over Wi-Fi (persist.adb.tcp.port=5555, RSA key required): only from the LAN over IPv4, nothing over IPv6.
adb_lan(){
  for t in iptables ip6tables; do $t -N adblan 2>/dev/null; $t -F adblan; $t -A adblan -i lo -j RETURN; done
  iptables -A adblan -s 192.168.42.0/24 -j RETURN
  for t in iptables ip6tables; do
    $t -A adblan -j DROP
    $t -C INPUT -p tcp --dport 5555 -j adblan 2>/dev/null || $t -I INPUT -p tcp --dport 5555 -j adblan
  done
}

# The camera app may reach loopback, the LAN and HTTPS (Google Photos upload); everything else is rejected.
lan_only(){
  adb_lan
  U=$(stat -c %u /data/data/$PKG 2>/dev/null); [ -n "$U" ] || return
  for t in iptables ip6tables; do $t -N camlan 2>/dev/null; $t -F camlan; done
  iptables -A camlan -d 127.0.0.0/8 -j RETURN
  iptables -A camlan -d 192.168.42.0/24 -j RETURN
  iptables -A camlan -p tcp --dport 443 -j RETURN       # HTTPS only: Google Photos upload
  iptables -A camlan -j REJECT
  ip6tables -A camlan -d ::1/128 -j RETURN
  ip6tables -A camlan -d fe80::/10 -j RETURN
  ip6tables -A camlan -d fc00::/7 -j RETURN
  ip6tables -A camlan -p tcp --dport 443 -j RETURN
  ip6tables -A camlan -j REJECT
  for t in iptables ip6tables; do
    $t -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null || $t -I OUTPUT -m owner --uid-owner $U -j camlan
  done
  log "lan-only firewall for uid $U"
}
fw_ok(){ for t in iptables ip6tables; do $t -C INPUT -p tcp --dport 5555 -j adblan 2>/dev/null || return 1; done
  U=$(stat -c %u /data/data/$PKG 2>/dev/null); iptables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null && ip6tables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null; }

# The camera service must be started from the foreground activity (Android 14 while-in-use camera rule),
# so start the activity; it shows the UI on the phone and starts the service. $1 = extra "boot" flag.
grants(){
  pm grant $PKG android.permission.CAMERA 2>/dev/null; pm grant $PKG android.permission.POST_NOTIFICATIONS 2>/dev/null
  appops set $PKG MANAGE_EXTERNAL_STORAGE allow
  dumpsys deviceidle whitelist +$PKG >/dev/null
}
start_cam(){
  # grants survive a reboot, so at boot the app goes first and they are only refreshed afterwards
  [ "$1" = true ] || grants
  am start -n $PKG/.MainActivity --ez boot ${1:-false} >/dev/null 2>&1
  input keyevent KEYCODE_WAKEUP
  i=0; while ! listening 8080 && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done
  [ "$1" = true ] && grants
}

start_ui(){
  ln -sfn $PHOTOS $MOD/www/photos
  $BB httpd -p 80 -h $MOD/www -c $MOD/httpd.conf && log "web UI started on :80"
}

# Power guard: when the charger is unplugged, shut down after GRACE seconds unless the countdown is cancelled in the UI
# (cgi-bin/power). Power coming back clears it. Booting without power starts in "cancelled" (no countdown).
# State for the UI in $PWR: "idle" | "countdown <deadline epoch>" | "cancelled".
# $DATA/simulate-unplug (test only) makes the guard behave as if the charger were gone.
PWR=$DATA/power
GRACE=60
on_power(){
  [ -f $DATA/simulate-unplug ] && return 1
  for f in /sys/class/power_supply/usb/online /sys/class/power_supply/ac/online /sys/class/power_supply/wireless/online /sys/class/power_supply/dc/online; do
    [ "$(cat $f 2>/dev/null)" = 1 ] && return 0
  done
  return 1
}
power_guard(){
  if on_power; then echo idle > $PWR; else echo cancelled > $PWR; log "power guard: started on battery, no countdown"; fi
  off=0
  while true; do
    st=$(cat $PWR 2>/dev/null)
    if on_power; then
      off=0; [ "$st" = idle ] || { echo idle > $PWR; log "power back (${st%% *})"; }
    else
      off=$((off + 1))
      case "$st" in
        idle) if [ $off -ge 2 ]; then
                echo "countdown $(( $(date +%s) + GRACE ))" > $PWR; log "power lost -> shutdown in ${GRACE}s unless cancelled"
                input keyevent KEYCODE_WAKEUP
              fi ;;
        countdown*) if [ "$(date +%s)" -ge "${st#countdown }" ]; then
                log "no power for ${GRACE}s -> stop recording, shut down"
                $BB wget -q -T 5 -O /dev/null "http://127.0.0.1:8080/api/record?action=stop" 2>/dev/null; sleep 2; sync
                echo shutdown > $PWR
                svc power shutdown || reboot -p
                sleep 30
              fi ;;
      esac
    fi
    sleep 1
  done
}

# None of this needs the Android framework, so it is ready before the boot animation ends. The guard goes first: it
# resets the state file, otherwise the UI would show the "shutdown" left over from the last power-off.
power_guard &
lan_only
start_ui
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 0.5; done
fw_ok || { log "firewall rules lost during boot -> re-apply"; lan_only; }     # netd may rebuild the tables while starting
log "boot: starting $PKG (uptime $(cut -d' ' -f1 /proc/uptime) s)"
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
