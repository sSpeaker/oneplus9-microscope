# usage: sh restore.sh remove.txt  -> re-installs every listed package for user 0
grep -v '^#' "$1" | grep . | while read p; do cmd package install-existing "$p" >/dev/null 2>&1 && echo "restored $p"; done
