#!/bin/bash
# Runs ON the Oracle server after GitHub Actions has copied the code there.
# Usage: DOMAIN=example.com bash ~/realestate/deploy/remote-deploy.sh
# Settings (KEY=value lines, including secrets) arrive on stdin, so they never
# show up in logs or in the process list.
set -euo pipefail

APP_DIR="$HOME/realestate"
DATA_DIR="$HOME/realestate-data"
ENV_FILE="$HOME/realestate.env"
DOMAIN="${DOMAIN:-}"

# Read the settings first, before anything else can consume stdin.
SETTINGS="$(cat)"

echo "==> Waiting for first-boot setup to finish (only slow on a brand-new server)"
cloud-init status --wait >/dev/null 2>&1 || true
if ! command -v node >/dev/null || ! systemctl cat realestate >/dev/null 2>&1; then
  echo "==> Server not set up yet: running the one-time setup now (about 5 minutes)"
  if ! command -v apt-get >/dev/null; then
    echo "ERROR: this server is not Ubuntu. Create the instance with the Canonical Ubuntu image (DEPLOY.md, step 2)." >&2
    exit 1
  fi
  sudo bash "$APP_DIR/deploy/oracle-setup.sh" </dev/null
fi

echo "==> Writing settings"
ALLOWED='^(ADMIN_PASSWORD|SITE_NAME|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|PUBLIC_BASE_URL|ADMIN_EMAILS|DEFAULT_OWNER_EMAIL|COOKIE_SECURE|MLS_(PROVIDER|NAME|BOARD|BASE_URL|DATASET|TOKEN_URL|SCOPE|CLIENT_ID|CLIENT_SECRET|ACCESS_TOKEN|SYNC_MINUTES|FULL_SYNC_DAYS|PHOTO_BATCH|WEBHOOK_SECRET))='
umask 077
printf '%s\n' "$SETTINGS" | grep -E "$ALLOWED" > "$ENV_FILE.new" || true
mv "$ENV_FILE.new" "$ENV_FILE"
umask 022
echo "    settings: $(cut -d= -f1 "$ENV_FILE" | tr '\n' ' ')"

echo "==> Installing dependencies"
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund

echo "==> Updating the database (a backup is taken before any change)"
DEFAULT_OWNER_EMAIL="$(grep -E '^DEFAULT_OWNER_EMAIL=' "$ENV_FILE" | cut -d= -f2- || true)"
DATA_DIR="$DATA_DIR" DEFAULT_OWNER_EMAIL="$DEFAULT_OWNER_EMAIL" npm run migrate --silent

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

echo "==> Checking public access on this server (nginx and firewall)"
# 1. nginx must answer on port 80 and pass requests to the app.
if ! curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; then
  echo "    nginx is not answering on port 80: restarting it"
  sudo systemctl enable --now nginx >/dev/null 2>&1 || true
  sudo systemctl restart nginx || true
  if ! curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; then
    echo "    still not answering: re-running the server setup"
    sudo bash "$APP_DIR/deploy/oracle-setup.sh" </dev/null
  fi
fi
curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null \
  || { echo "ERROR: nginx does not reach the app on port 80" >&2; sudo nginx -t || true; exit 1; }
echo "    ok: nginx serves the app on port 80"
if sudo ss -ltn | grep -qE '(0\.0\.0\.0|\*|\[::\]):80\s'; then
  echo "    ok: port 80 listens on all addresses"
else
  echo "    WARNING: nothing listens on 0.0.0.0:80"
fi

# 2. The server's own firewall (Oracle's Ubuntu image rejects everything but SSH).
#    The ACCEPT rules must come before Oracle's REJECT rule.
changed=no
for port in 80 443; do
  rules="$(sudo iptables -L INPUT --line-numbers -n)"
  first_accept=$(printf '%s\n' "$rules" | awk -v p="dpt:$port( |$)" '$2=="ACCEPT" && $0 ~ p {print $1; exit}')
  first_reject=$(printf '%s\n' "$rules" | awk '$2=="REJECT" || $2=="DROP" {print $1; exit}')
  if [ -z "$first_accept" ] || { [ -n "$first_reject" ] && [ "$first_accept" -gt "$first_reject" ]; }; then
    sudo iptables -I INPUT 1 -p tcp --dport "$port" -m state --state NEW -j ACCEPT
    changed=yes
  fi
  if command -v ufw >/dev/null && sudo ufw status | grep -q '^Status: active'; then
    sudo ufw allow "$port/tcp" >/dev/null
  fi
done
if [ "$changed" = yes ]; then
  sudo netfilter-persistent save >/dev/null 2>&1 || true
  echo "    fixed: opened TCP 80 and 443 in the server firewall"
else
  echo "    ok: server firewall allows TCP 80 and 443"
fi

echo "==> Deploy finished"
