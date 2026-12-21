set -e
W=/data/adb/modules/microscope/www
rm -rf $W.new && cp -r /data/local/tmp/www $W.new
ln -sfn /data/media/0/Microscope $W.new/photos
chmod 755 $W.new/cgi-bin/*; chmod 644 $W.new/cgi-bin/common.sh
rm -rf $W.old; mv $W $W.old; mv $W.new $W; rm -rf $W.old /data/local/tmp/www
ls $W $W/cgi-bin
M=/data/adb/modules/microscope
for p in $(ps -A -o PID,ARGS | grep "httpd -p 80" | grep -v grep | awk '{print $1}'); do kill $p; done
sleep 1
/data/adb/magisk/busybox httpd -p 80 -h $M/www -c $M/httpd.conf && echo restarted
