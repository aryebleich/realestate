#!/bin/bash
# Runs ON the Oracle server after GitHub Actions has copied the code there.
# Usage: DOMAIN=example.com bash ~/realestate/deploy/remote-deploy.sh
# The admin password arrives on stdin (so it never shows in logs or `ps`).
set -euo pipefail

APP_DIR="$HOME/realestate"
DATA_DIR="$HOME/realestate-data"
ENV_FILE="$HOME/realestate.env"
DOMAIN="${DOMAIN:-}"

echo "==> Waiting for first-boot setup to finish (only slow on a brand-new server)"
cloud-init status --wait >/dev/null 2>&1 || true
if ! command -v node >/dev/null || ! systemctl cat realestate >/dev/null 2>&1; then
  echo "ERROR: the server was not set up. Did you paste deploy/oracle-setup.sh as the"
  echo "cloud-init script when creating the instance? See DEPLOY.md, step 2." >&2
  exit 1
fi

echo "==> Writing settings"
ADMIN_PASSWORD="$(cat)"
umask 077
{
  printf 'ADMIN_PASSWORD=%s\n' "$ADMIN_PASSWORD"
  if [ -n "${SITE_NAME:-}" ]; then printf 'SITE_NAME=%s\n' "$SITE_NAME"; fi
} > "$ENV_FILE"
umask 022

echo "==> Installing dependencies"
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund

echo "==> Adding sample listings (first deploy only)"
DATA_DIR="$DATA_DIR" npm run seed --silent

echo "==> Restarting the website"
sudo systemctl restart realestate
for i in $(seq 1 30); do
  curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:3000/healthz >/dev/null || { sudo journalctl -u realestate -n 50 --no-pager; exit 1; }
echo "    website is running"

if [ -n "$DOMAIN" ]; then
  echo "==> Configuring domain $DOMAIN"
  CONF=/etc/nginx/sites-available/realestate
  sudo sed -i "s/^\(\s*\)server_name .*;/\1server_name $DOMAIN www.$DOMAIN;/" "$CONF"
  sudo nginx -t && sudo systemctl reload nginx
  if ! sudo test -d "/etc/letsencrypt/live/$DOMAIN"; then
    echo "==> Getting a free HTTPS certificate"
    CERTBOT="sudo certbot --nginx --non-interactive --agree-tos --register-unsafely-without-email --redirect"
    $CERTBOT -d "$DOMAIN" -d "www.$DOMAIN" \
      || $CERTBOT -d "$DOMAIN" \
      || echo "WARNING: HTTPS not set up yet. Check that the domain's DNS A record points to this server, then deploy again."
  fi
fi

echo "==> Deploy finished"
