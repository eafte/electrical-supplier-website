#!/bin/sh
set -eu
dns=$(awk '/^nameserver /{print $2; exit}' /etc/resolv.conf)
test -n "$dns"
sed -e "s/127.0.0.11/$dns/" \
    -e "s/backend:5000/backend.$POD_NAMESPACE.svc.${CLUSTER_DOMAIN:-cluster.local}:5000/" \
    -e 's|/etc/nginx/conf.d/default.conf|/tmp/edge.conf|' \
    /etc/nginx/nginx.conf > /tmp/runtime.conf
sed 's|listen 8080;|listen 8443 ssl; ssl_certificate /tls/tls.crt; ssl_certificate_key /tls/tls.key; ssl_protocols TLSv1.2 TLSv1.3;|' \
    /etc/nginx/conf.d/default.conf > /tmp/edge.conf
exec nginx -e stderr -c /tmp/runtime.conf -g 'daemon off;'
