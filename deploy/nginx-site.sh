#!/bin/bash
# Writes the nginx site for the app and reloads nginx. Run with sudo.
#   nginx-site.sh http                      port 80 serves the app
#   nginx-site.sh https <cert> "<names>"    port 80 and 443 serve the app
#   nginx-site.sh redirect <cert> "<names>" port 443 serves the app; port 80 redirects to it
# <cert> is the Let's Encrypt certificate name (its folder in /etc/letsencrypt/live);
# the first of <names> is the site's address.
set -euo pipefail
MODE="$1"; CERT="${2:-}"; NAMES="${3:-$CERT}"; PRIMARY="${NAMES%% *}"
CONF=/etc/nginx/sites-available/realestate
mkdir -p /var/www/letsencrypt

app_locations() {
  cat <<'NGINX'
    client_max_body_size 200M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }

    # Shown until the first deploy has started the app.
    error_page 502 503 /setup/index.html;
    location /setup/ { root /var/www; internal; }
NGINX
}
acme='    # Let'"'"'s Encrypt checks and renews the certificate here.
    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }'

{
  echo "server {"
  echo "    listen 80 default_server;"
  echo "    listen [::]:80 default_server;"
  echo "    server_name _;"
  echo "$acme"
  if [ "$MODE" = redirect ]; then
    echo "    location / { return 301 https://$PRIMARY\$request_uri; }"
  else
    app_locations
  fi
  echo "}"
  if [ "$MODE" = https ] || [ "$MODE" = redirect ]; then
    live="/etc/letsencrypt/live/$CERT"
    cat <<NGINX
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    http2 on;
    server_name $NAMES;
    ssl_certificate     $live/fullchain.pem;
    ssl_certificate_key $live/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;
NGINX
    app_locations
    echo "}"
  fi
} > "$CONF.new"

# "http2 on" needs nginx 1.25.1; older versions take it on the listen line.
ver=$(nginx -v 2>&1 | sed -n 's|.*nginx/\([0-9.]*\).*|\1|p')
if [ "$(printf '%s\n' "1.25.1" "$ver" | sort -V | head -1)" != "1.25.1" ]; then
  sed -i -e '/^    http2 on;$/d' -e 's/listen \(.*\)443 ssl default_server;/listen \1443 ssl http2 default_server;/' "$CONF.new"
fi

cp "$CONF" "$CONF.bak" 2>/dev/null || true
mv "$CONF.new" "$CONF"
ln -sf "$CONF" /etc/nginx/sites-enabled/realestate
rm -f /etc/nginx/sites-enabled/default
if ! nginx -t 2>/dev/null; then
  echo "ERROR: the new nginx configuration is invalid; keeping the previous one" >&2
  nginx -t || true
  [ -f "$CONF.bak" ] && mv "$CONF.bak" "$CONF"
  exit 1
fi
systemctl reload nginx
