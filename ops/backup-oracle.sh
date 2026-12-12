#!/bin/sh
set -eu
umask 077
# invoke on oracle as root; preserve the complete stopped backend.
backup_dir=${1:?usage: backup-oracle.sh /absolute/backup/directory}
case "$backup_dir" in /*) ;; *) exit 2 ;; esac
install -d -m 700 "$backup_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$backup_dir/habit-system-$stamp.tar.gz"
# the mcp server is stopped with the backend so both archives describe the same moment.
units=habit-system-fullstack
if [ -d /var/lib/flint-mcp ]; then units="flint-mcp $units"; fi
systemctl stop $units
# PIPE too: a reader that stops early must never leave the services stopped.
trap 'systemctl start $units' EXIT HUP INT TERM PIPE
# snapback6 and its commit archive are the live backend; deployment is the retired snapback 4 store.
parts=
for part in snapback6 snapback6-archive deployment; do
  if [ -e "/var/lib/habit-system-fullstack/$part" ]; then parts="$parts $part"; fi
done
tar -czf "$archive" -C /var/lib/habit-system-fullstack $parts
chmod 600 "$archive"
printf '%s\n' "$archive"
if [ -d /var/lib/flint-mcp/accounts ]; then
  # replicas can hold pending writes. authorization always starts fresh on restore.
  tar -czf "$backup_dir/flint-mcp-$stamp.tar.gz" -C /var/lib flint-mcp/accounts
  chmod 600 "$backup_dir/flint-mcp-$stamp.tar.gz"
  printf '%s\n' "$backup_dir/flint-mcp-$stamp.tar.gz"
fi
