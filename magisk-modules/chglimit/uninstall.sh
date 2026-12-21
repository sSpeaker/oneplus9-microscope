#!/system/bin/sh
echo 1 > /sys/class/oplus_chg/battery/mmi_charging_enable
rm -f /data/adb/chglimit.conf /data/adb/chglimit.log
