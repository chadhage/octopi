#!/bin/sh
set -eu
input=$(cat)
case "$input" in
  '{"mode":"wait"}') exec /bin/sleep 90 ;;
  '{"mode":"large"}') head -c 70000 /dev/zero; exit ;;
esac
test "$(id -u)" = 65534
test -z "${OCTOPI_WORKER_TEST_SECRET:-}"
test ! -e /run/podman/podman.sock
test ! -e /var/run/docker.sock
awk '$1 == "NoNewPrivs:" { exit ($2 != 1) }' /proc/self/status
awk '$1 == "CapEff:" { exit ($2 !~ /^0+$/) }' /proc/self/status
test "$(awk 'NR > 2 { sub(":", "", $1); print $1 }' /proc/net/dev)" = lo
if touch /writable/file 2>/dev/null || touch /declared/file 2>/dev/null; then exit 1; fi
touch /tmp/file
printf '%s' "$input"
