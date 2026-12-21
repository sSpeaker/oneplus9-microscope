#!/system/bin/sh
PKG=com.pas.webcam
LOG=/data/adb/ipwebcam-autostart.log
log(){ echo "$(date '+%F %T') $*" >> "$LOG"; [ $(wc -c < "$LOG") -gt 100000 ] && tail -n 300 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; }
listening(){ grep -qiE ':1F90 .* 0A ' /proc/net/tcp /proc/net/tcp6 2>/dev/null; }   # 0x1F90 = 8080, 0A = LISTEN
start_cam(){
  appops set $PKG SYSTEM_ALERT_WINDOW allow; appops set $PKG RUN_ANY_IN_BACKGROUND allow
  dumpsys deviceidle whitelist +$PKG >/dev/null
  input keyevent KEYCODE_WAKEUP
  am start -n $PKG/.Rolling >/dev/null 2>&1
  sleep 20
  input keyevent KEYCODE_SLEEP
}
lan_only(){
  U=$(stat -c %u /data/data/$PKG 2>/dev/null); [ -n "$U" ] || return
  for t in iptables ip6tables; do
    $t -N camlan 2>/dev/null; $t -F camlan
  done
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
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 5; done
lan_only
sleep 15
log "boot: starting $PKG"
start_cam
while true; do
  sleep 60
  U=$(stat -c %u /data/data/$PKG 2>/dev/null)
  if ! iptables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null || ! ip6tables -C OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null; then
    log "firewall rules missing -> re-apply"; lan_only
  fi
  if ! listening; then
    log "port 8080 not listening -> restart"
    am force-stop $PKG; sleep 2; start_cam
  fi
done
