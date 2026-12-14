# Putting the website online (Oracle Cloud Always Free)

Everything on the server is automated. You only do the parts that need *you*:
open the account, click "Create instance", and give GitHub three secrets.
Total time: about 20 minutes.

> **The website is served by the Oracle server, not by GitHub Pages.** This is an Express
> app with a database; GitHub Pages can only host static files. So that
> `https://aryebleich.github.io/realestate/` still works, every deploy publishes a small page
> there that forwards visitors to the real site (`https://your-domain` if `DOMAIN` is set,
> otherwise `http://YOUR_PUBLIC_IP`). For that, set **Settings → Pages → Source** to
> **GitHub Actions** (once). Until then Pages shows this repository's README.

---

## Step 1: Open the Oracle Cloud account (once)

1. Go to <https://www.oracle.com/cloud/free/> → **Start for free**.
2. Fill in country, name and email, then confirm the email.
3. Choose a password and a **Cloud Account Name** (write it down, you need it to sign in).
4. **Home Region:** pick the one closest to your visitors. It can't be changed later.
5. Add a phone number and a credit card. The card is only for identity checks;
   Always Free resources are never charged.
6. Wait for the "account is ready" email, then sign in at <https://cloud.oracle.com>.

## Step 2: Create the server

1. Menu ☰ → **Compute → Instances → Create instance**.
2. **Name:** `realestate-web`
3. **Image and shape → Change image:** *Canonical Ubuntu 24.04*.
   **Change shape:** *Ampere → VM.Standard.A1.Flex*, **1 OCPU / 6 GB** is enough
   (the free allowance is 4 OCPU / 24 GB for *all* Ampere servers in the account
   together, so this leaves room for other sites). If it says *Out of capacity*, choose
   *AMD → VM.Standard.E2.1.Micro* instead (also free).
4. **Networking:** leave the defaults; make sure **Assign a public IPv4 address** is on.
5. **Add SSH keys:** *Generate a key pair for me* → **Save private key**.
   Keep this `.key` file, because you need it in Step 4.
6. Click **Show advanced options → Management → Paste cloud-init script**, and
   paste the *entire* contents of [`deploy/oracle-setup.sh`](deploy/oracle-setup.sh).
7. Click **Create**. When it shows **Running**, copy the **Public IP address**.

The server now installs everything by itself (about 5 minutes).

## Step 3: Open the web ports in Oracle's firewall

1. On the instance page click the **Subnet** link → **Security** (or **Security Lists**)
   → **Default Security List for …** → **Add Ingress Rules**.
2. Add a rule: Source CIDR `0.0.0.0/0`, IP Protocol `TCP`, Destination Port Range `80,443`.
3. **Add Ingress Rules** to save.

Two rules or one: either a single rule with Destination Port Range `80,443`, or one rule for
`80` and one for `443`. Leave Source Port Range empty and *Stateless* unticked. If the instance
uses a **Network Security Group** (instance page → *Network security groups*), add the same
two rules there too.

The server's own firewall (iptables) is opened by the setup, and every deploy checks it and
the web server again, so the Security List is the only part you do by hand.

Check: open `http://YOUR_PUBLIC_IP` in a browser. Once setup has finished you'll see
**"The server is ready ✔"**.

### Automatic firewall fix (optional)

If the deploy finds the site unreachable it can add the Security List rules itself, using an
Oracle API key. In the Oracle console: profile icon → **My profile** → **API keys** →
**Add API key** → *Generate API key pair* → **Download private key** → **Add**. The
confirmation shows a config snippet. Add these GitHub repository secrets from it:

| Secret | Value |
|---|---|
| `OCI_USER_OCID` | `user=` value |
| `OCI_TENANCY_OCID` | `tenancy=` value |
| `OCI_FINGERPRINT` | `fingerprint=` value |
| `OCI_PRIVATE_KEY` | the whole downloaded private key file (`-----BEGIN PRIVATE KEY-----` …) |

Your own user (an administrator of a new Always Free account) already has the permissions.
Another user needs a policy like `Allow group <group> to manage virtual-network-family in
tenancy` and `Allow group <group> to read instance-family in tenancy`. The workflow only adds
rules for TCP 80 and 443 from anywhere and never removes any.

## Step 4: Connect GitHub to the server

In GitHub open this repository → **Settings → Secrets and variables → Actions**.

On the **Secrets** tab click **New repository secret** three times:

| Name | Value |
|---|---|
| `ORACLE_HOST` | The public IP, e.g. `140.238.12.34` |
| `ORACLE_SSH_KEY` | Open the `.key` file from Step 2 in a text editor and paste **all** of it, including the `-----BEGIN` and `-----END` lines |
| `ADMIN_PASSWORD` | A password you choose for the website's admin panel (letters and numbers) |

For Google sign-in, also add these secrets (see [docs/GOOGLE_SIGN_IN.md](docs/GOOGLE_SIGN_IN.md)):

| Name | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | From Google Cloud Console, ends in `.apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | From Google Cloud Console, starts with `GOCSPX-` |

Optional, on the **Variables** tab:

| Name | Value |
|---|---|
| `DOMAIN` | Your domain, e.g. `myrealestate.com` (no `https://`, no `www.`). Without it the site still gets HTTPS on a free automatic address (Step 6). |
| `AUTO_HTTPS` | `off` keeps the site on plain `http://IP` when no `DOMAIN` is set. |
| `ADMIN_EMAILS` | Your Gmail address (comma-separate several). These accounts become admins. |
| `DEFAULT_OWNER_EMAIL` | Your Gmail address. You take over all listings that existed before accounts were added. |
| `SITE_NAME` | The name shown on the site, e.g. `Bleich Realty`. Default: *Terrastone Realty* |

## Step 5: Deploy

Merge this code into the `main` branch. Every push to `main` deploys automatically.
To deploy by hand: **Actions → Deploy to Oracle Cloud → Run workflow**.

When the run is green, the website is live at `https://YOUR-IP-WITH-DASHES.sslip.io`
(for example `https://140-238-12-34.sslip.io`); `http://YOUR_PUBLIC_IP` redirects there.
Every push to `main` deploys there automatically, and the run only goes green once
`https://…sslip.io/version` answers with the commit that was just pushed.
The run's summary shows the exact address.

- **Sign in:** `/login`, with Google, or as the site owner with your `ADMIN_PASSWORD`.
- **Admin panel:** `/admin` shows every user's listings and inquiries, and `/admin/users` manages roles.
- Every deploy first runs the tests, then backs up and migrates the database.
- The site starts with 12 sample listings so it doesn't look empty. Delete them in the admin
  panel; they won't come back.

## Step 6: HTTPS

HTTPS is automatic. Every deploy:

1. picks the address: your `DOMAIN`, or else the free `<ip-with-dashes>.sslip.io`, which always
   points at your server's IP (no sign-up, nothing to configure);
2. gets a free Let's Encrypt certificate for it (renewed automatically by certbot's timer);
3. checks from the internet that port 443 answers (opening it in the Oracle Security List if
   the `OCI_*` secrets are set), and only then redirects `http://` to `https://` and turns on
   secure cookies and HSTS.

If any step fails, the site stays on HTTP and the run shows a warning saying why. Nothing breaks.

Google sign-in: add `https://<your address>/auth/google/callback` as an authorized redirect URI
in Google Cloud Console (docs/GOOGLE_SIGN_IN.md).

### Your own domain

1. Buy a domain (Cloudflare, Namecheap, Porkbun, …).
2. In its DNS settings add two **A records**: `@` → your IP, and `www` → your IP.
3. Add the `DOMAIN` variable (Step 4) and run the workflow again.
   It sets up a free Let's Encrypt certificate that renews itself.

Tip: so the IP never changes, reserve it: **Networking → IP management → Reserved public IPs**.

---

## Good to know

- **Where data lives:** listings, inquiries and photos are in `/home/ubuntu/realestate-data`
  on the server. A backup is made every night to `/home/ubuntu/backups` (last 7 days).
- **Idle servers:** Oracle may reclaim a free server that sits almost unused for 7 days.
  Upgrading the account to *Pay As You Go* (Billing → Upgrade) prevents this; Always Free
  resources stay free, but anything you create beyond them is charged.
- **Logs:** SSH in with
  `ssh -i your-key.key ubuntu@YOUR_PUBLIC_IP`, then run `journalctl -u realestate -f`.
  Setup log: `/var/log/realestate-setup.log`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Browser can't reach `http://IP` at all; the Action says port 80 *times out* | Step 3 wasn't done (Security List, or a Network Security Group), or the instance has no public IP. |
| `aryebleich.github.io/realestate` shows the README | Settings → Pages → Source: **GitHub Actions**, then re-run the workflow. It will forward to the site. |
| Shows "The server is ready" but never the site | The deploy hasn't run. Check the secrets (Step 4) and the **Actions** tab. |
| Forgot the cloud-init script in Step 2 | No problem: the first deploy notices and runs the setup itself (adds ~5 minutes). |
| Action fails at "Set up SSH" | `ORACLE_SSH_KEY` must be the **private** key (`.key`), pasted whole. |
| HTTPS warning in the Action log | The domain's DNS doesn't point to the server yet, or TCP 443 is closed in the Oracle Security List. Fix it, then re-run. |

## MLS listings (optional)

The MLS feed stays off until `MLS_PROVIDER` is set. Add the provider's credentials as
repository **secrets** (`MLS_CLIENT_ID`, `MLS_CLIENT_SECRET` or `MLS_ACCESS_TOKEN`, and
`MLS_WEBHOOK_SECRET`) and the rest as **variables** (`MLS_PROVIDER`, `MLS_NAME`, `MLS_BOARD`,
`MLS_BASE_URL`, `MLS_DATASET`, `MLS_TOKEN_URL`, `MLS_SCOPE`, `MLS_SYNC_MINUTES`,
`MLS_FULL_SYNC_DAYS`), then run the deploy again. Details: [docs/MLS.md](docs/MLS.md).

## Operations features (optional)

Everything works without these; each one switches on when its settings are present.
Add them in GitHub under **Settings → Secrets and variables → Actions**, then redeploy.

- **Secrets:** `ANTHROPIC_API_KEY` (AI features), `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`
  (online rent payments; in Stripe, point a webhook at `https://YOUR-SITE/webhooks/stripe` for the
  `checkout.session.*` events), `SMTP_URL` (email, e.g. `smtps://user:password@smtp.example.com:465`).
- **Variables:** `MAIL_FROM`, `ANTHROPIC_MODEL`, `AI_PROVIDER` (`off` to disable AI), `JOBS` (`off`
  to stop scheduled jobs).

The site's status of each service is on **API & integrations** in the workspace. See
[docs/OPERATIONS.md](docs/OPERATIONS.md) for what each feature does and what to review before using it.


### Make an existing account admin

Actions → **Deploy to Oracle Cloud** → **Run workflow**, and paste the SHA-256 of the
account's lower-case email into *admin_email_sha256* (for example
`printf '%s' you@example.com | sha256sum`). The email itself never appears in the repo or
the logs. The account must already exist (sign up first).
