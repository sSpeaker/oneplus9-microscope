M=/data/adb/modules/microscope
for p in $(ps -A -o PID,ARGS | grep "httpd -p 80" | grep -v grep | awk '{print $1}'); do kill $p; done
sleep 1
/data/adb/magisk/busybox httpd -p 80 -h $M/www -c $M/httpd.conf && echo restarted
