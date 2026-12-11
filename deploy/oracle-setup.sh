#!/bin/bash
# =====================================================================
#  Oracle Cloud server setup for the real estate website.
#
#  Paste this whole file into:
#    Create instance -> Show advanced options -> Management ->
#    "Paste cloud-init script"
#  It runs once, automatically, the first time the server boots
#  (takes about 5 minutes). It works on Ubuntu 22.04 / 24.04, on both
#  the Ampere (A1.Flex) and AMD (E2.1.Micro) Always Free shapes.
#
#  After it finishes, GitHub Actions copies the website onto the server
#  (see .github/workflows/deploy.yml and DEPLOY.md).
# =====================================================================
set -euxo pipefail
exec > >(tee -a /var/log/realestate-setup.log) 2>&1
export DEBIAN_FRONTEND=noninteractive

APP_USER=ubuntu
APP_HOME=/home/$APP_USER
APP_DIR=$APP_HOME/realestate
DATA_DIR=$APP_HOME/realestate-data

# --- 1. Swap: the free AMD micro VM has only 1 GB RAM ---------------------
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# --- 2. Software ----------------------------------------------------------
apt-get -o DPkg::Lock::Timeout=600 update
apt-get -o DPkg::Lock::Timeout=600 -y upgrade
apt-get -o DPkg::Lock::Timeout=600 install -y ca-certificates curl gnupg nginx rsync certbot python3-certbot-nginx iptables-persistent
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get -o DPkg::Lock::Timeout=600 install -y nodejs

# --- 3. Open ports 80/443 in the server's own firewall ---------------------
# Oracle's Ubuntu images ship iptables rules that block everything but SSH.
for port in 80 443; do
  iptables -C INPUT -p tcp --dport "$port" -m state --state NEW -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 1 -p tcp --dport "$port" -m state --state NEW -j ACCEPT
done
netfilter-persistent save

# --- 4. Folders -----------------------------------------------------------
mkdir -p "$APP_DIR" "$DATA_DIR/uploads" "$APP_HOME/backups"
touch "$APP_HOME/realestate.env"
chmod 600 "$APP_HOME/realestate.env"
chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$DATA_DIR" "$APP_HOME/backups" "$APP_HOME/realestate.env"

# --- 5. Run the website as a service (starts once the code is deployed) ----
cat > /etc/systemd/system/realestate.service <<EOF
[Unit]
Description=Real estate website
After=network.target
ConditionPathExists=$APP_DIR/server.js

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=DATA_DIR=$DATA_DIR
EnvironmentFile=-$APP_HOME/realestate.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable realestate

# --- 6. Nginx: public web server in front of the app ----------------------
mkdir -p /var/www/setup
cat > /var/www/setup/index.html <<'EOF'
<!DOCTYPE html><html><head><meta charset="utf-8"><title>Almost ready</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f7f8fa;color:#1d2430}</style>
</head><body><div><h1>The server is ready ✔</h1><p>Waiting for the website to be deployed from GitHub.</p></div></body></html>
EOF

cat > /etc/nginx/sites-available/realestate <<'EOF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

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
}
EOF
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/realestate /etc/nginx/sites-enabled/realestate
nginx -t
systemctl enable nginx
systemctl reload nginx

# --- 7. Daily copy of photos and documents (keeps 7 days; the app backs up the database itself) -----
cat > /etc/cron.d/realestate-backup <<EOF
30 3 * * * $APP_USER tar czf $APP_HOME/backups/data-\$(date +\%a).tgz --exclude=realestate-data/backups -C $APP_HOME realestate-data
EOF

# --- 8. Automatic security updates ----------------------------------------
apt-get -o DPkg::Lock::Timeout=600 install -y unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "REALESTATE SETUP COMPLETE"
