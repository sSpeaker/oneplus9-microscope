#!/system/bin/sh
# Charge limiter for OnePlus/OPLUS kernels. Runs as root from Magisk late_start.
CONF=/data/adb/chglimit.conf
LOG=/data/adb/chglimit.log
B=/sys/class/power_supply/battery
SW=/sys/class/oplus_chg/battery/mmi_charging_enable
[ -f "$CONF" ] || printf 'START=55\nSTOP=60\nTEMP_MAX=420\nINTERVAL=30\n' > "$CONF"
log(){ echo "$(date '+%F %T') $*" >> "$LOG"; [ $(wc -c < "$LOG") -gt 200000 ] && tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; }
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 5; done
log "start"
while true; do
  . "$CONF"
  cap=$(cat $B/capacity); t=$(cat $B/temp); en=$(cat $SW)
  want=$en
  if [ "$t" -ge "${TEMP_MAX:-420}" ]; then want=0
  elif [ "$cap" -ge "${STOP:-60}" ]; then want=0
  elif [ "$cap" -le "${START:-55}" ]; then want=1
  fi
  if [ "$want" != "$en" ]; then echo "$want" > $SW; log "cap=$cap% temp=$t -> charging=$want"; fi
  sleep "${INTERVAL:-30}"
done
