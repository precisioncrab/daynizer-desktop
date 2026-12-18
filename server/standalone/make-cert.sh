#!/bin/sh
# Make the 10-year self-signed certificate Radicale serves https with.
#
#   ./make-cert.sh 192.168.1.20          (the box's LAN IP; more IPs or names may follow)
#   ./make-cert.sh 192.168.1.20 pi.lan
#
# Writes config/cert.pem and config/key.pem and prints the SHA-256 fingerprint,
# which clients show when they ask you to trust the certificate. Needs openssl
# 1.1.1 or newer (Debian, Ubuntu, Raspberry Pi OS and Synology DSM 7 have it).
# Ten years, because clients warn again each time the certificate changes.
set -eu
cd "$(dirname "$0")"

if [ $# -lt 1 ]; then
  echo "Usage: ./make-cert.sh <box-ip> [more IPs or host names]"
  exit 2
fi
if [ -e config/key.pem ]; then
  echo "config/key.pem already exists. A new certificate means every client trusts it again."
  echo "Delete config/cert.pem and config/key.pem first if that is what you want."
  exit 1
fi

san=""
for host in "$@"; do
  case "$host" in
    *[!0-9.]*) entry="DNS:$host" ;;   # anything but digits and dots is a name
    *)         entry="IP:$host" ;;
  esac
  san="${san:+$san,}$entry"
done
san="$san,DNS:localhost,IP:127.0.0.1"

mkdir -p config
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -keyout config/key.pem -out config/cert.pem \
  -subj "/CN=$1" -addext "subjectAltName=$san" 2>/dev/null

# Radicale runs as uid 2999 inside the container and must read the key.
if [ "$(id -u)" = 0 ]; then
  chown 2999:2999 config/key.pem
  chmod 600 config/key.pem
else
  chmod 644 config/key.pem
fi
chmod 644 config/cert.pem

echo "Certificate for: $san (valid 10 years)"
openssl x509 -in config/cert.pem -noout -fingerprint -sha256
