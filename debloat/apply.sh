# usage: sh apply.sh remove.txt   (runs as root on the phone)
grep -v '^#' "$1" | grep . | while read p; do
  if ! pm list packages | grep -qx "package:$p"; then echo "skip $p"; continue; fi
  echo "$(pm uninstall -k --user 0 "$p" 2>&1) $p"
done
