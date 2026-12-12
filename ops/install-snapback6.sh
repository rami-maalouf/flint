#!/bin/sh
# installs the pinned snapback 6 server binary on the oracle host (linux arm64, glibc).
# usage, as root on the host: install-snapback6.sh <version> <npm-integrity>
# read the integrity on a trusted machine first:
#   npm view @expo/snapback6-linux-arm64-gnu@<version> dist.integrity
# the version must match @expo/snapback6 in package.json, so the server and the clients agree.
set -eu
umask 022
version=${1:?usage: install-snapback6.sh <version> <sha512-integrity>}
integrity=${2:?usage: install-snapback6.sh <version> <sha512-integrity>}
case "$integrity" in sha512-*) ;; *) echo 'expected an npm sha512 integrity string' >&2; exit 2 ;; esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
url="https://registry.npmjs.org/@expo/snapback6-linux-arm64-gnu/-/snapback6-linux-arm64-gnu-$version.tgz"
curl -fsSL -o "$work/package.tgz" "$url"
actual="sha512-$(openssl dgst -sha512 -binary "$work/package.tgz" | base64 -w0)"
if [ "$actual" != "$integrity" ]; then echo "integrity mismatch: $actual" >&2; exit 1; fi
tar -xzf "$work/package.tgz" -C "$work"
binary="$work/package/bin/snapback6"
[ -f "$binary" ] || { echo 'no snapback6 binary in the package' >&2; exit 1; }
install -d -m 755 /opt/habit-system-fullstack
install -m 755 "$binary" "/opt/habit-system-fullstack/snapback6-$version"
ln -sfn "snapback6-$version" /opt/habit-system-fullstack/snapback6
/opt/habit-system-fullstack/snapback6 --version
