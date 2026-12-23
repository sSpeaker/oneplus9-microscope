# Install /data/local/tmp/service.sh as the module's supervisor and restart it (run as root on the phone).
D=/data/adb/modules/microscope
B=/data/adb/microscope/service.sh.bak-$(date +%F-%H%M%S)
cp $D/service.sh $B
cp /data/local/tmp/service.sh $D/service.sh && chmod 755 $D/service.sh
for p in $(ps -A -o PID,ARGS | grep "microscope/service.sh" | grep -v grep | awk '{print $1}'); do kill $p; done
/data/adb/magisk/busybox setsid sh $D/service.sh </dev/null >/dev/null 2>&1 &
sleep 2; echo "supervisor processes: $(ps -A -o PID,ARGS | grep 'microscope/service.sh' | grep -v grep | wc -l)"
