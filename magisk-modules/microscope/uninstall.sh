#!/system/bin/sh
U=$(stat -c %u /data/data/com.homelab.microscope 2>/dev/null)
for t in iptables ip6tables; do
  $t -D OUTPUT -m owner --uid-owner $U -j camlan 2>/dev/null; $t -F camlan 2>/dev/null; $t -X camlan 2>/dev/null
done
# photos/videos in /sdcard/Microscope and UI settings in /data/adb/microscope are kept
