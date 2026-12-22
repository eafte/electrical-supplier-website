#!/usr/bin/env bash
# Exercise the documented Nginx configuration, without contacting a live site.
set -euo pipefail
work=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -f "$work/default.conf" "$work/fullchain.pem" "$work/privkey.pem"
  rmdir "$work"
}
trap cleanup EXIT
awk '/^[[:space:]]*```nginx$/ {section=1; next} section && /```/ {exit} section {print}' PRODUCTION_SETUP.md |
  sed 's|/etc/letsencrypt/live/yourdomain.com/|/etc/nginx/test-certs/|g' > "$work/default.conf"
grep -Eq '^[[:space:]]*ssl_protocols[[:space:]]+TLSv1\.2[[:space:]]+TLSv1\.3;' "$work/default.conf"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=yourdomain.com \
  -addext 'subjectAltName=DNS:yourdomain.com' \
  -keyout "$work/privkey.pem" -out "$work/fullchain.pem"
container=$(docker run --rm -d -p 127.0.0.1::443 \
  -v "$work:/etc/nginx/test-certs:ro" \
  -v "$work/default.conf:/etc/nginx/conf.d/default.conf:ro" \
  --entrypoint nginx nginx:1.30-alpine -g 'daemon off;')
docker exec "$container" nginx -t
endpoint=$(docker port "$container" 443/tcp)
for version in tls1_2 tls1_3; do
  openssl s_client -connect "$endpoint" -servername yourdomain.com \
    -verify_hostname yourdomain.com -verify_return_error -CAfile "$work/fullchain.pem" \
    "-$version" -brief </dev/null
done
