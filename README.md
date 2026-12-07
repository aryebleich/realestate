# Real estate website

A multi-user real estate listings site:

- **Public:** home page with search, filterable listings, property pages with photo galleries, contact forms.
- **Accounts (Google sign-in):** every user gets a private dashboard to list their own properties and handle
  inquiries about them, plus saved properties, saved searches and settings (light/dark theme).
  Nobody can see or change another user's data.
- **Admin:** admins see and manage everything and can promote users (`/admin`, `/admin/users`).

**Stack:** Node.js 22 + Express + EJS, SQLite (built into Node). **Hosting:** Oracle Cloud Always Free,
auto-deployed by GitHub Actions after the tests pass. See [DEPLOY.md](DEPLOY.md) and
[docs/GOOGLE_SIGN_IN.md](docs/GOOGLE_SIGN_IN.md).

## Run on your computer

```bash
npm install
cp .env.example .env        # then fill in the values
npm run seed                # optional: sample listings
node --env-file=.env server.js   # http://localhost:3000
```

## Tests

```bash
npm test
```

They cover user isolation (pages, API and data layer), Google ID-token verification and the
sign-in flow, and the multi-user migration. GitHub runs them before every deploy, and a
failing test blocks the deploy.

## Database migrations

Migrations live in `migrations/` and run automatically when the app starts. A copy of the
database is saved to `DATA_DIR/backups/` before any pending migration runs. To run them
and show their status by hand:

```bash
npm run migrate
```

`002_multi_user` creates the users table and gives every existing listing and inquiry to
a default owner account (an admin). Set `DEFAULT_OWNER_EMAIL` to your Google email and you
take over that account, with all the existing data, the first time you sign in.

## Settings (environment variables)

See [.env.example](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | Public address; the Google redirect URI is `PUBLIC_BASE_URL/auth/google/callback` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(none: Google sign-in off)* | OAuth client from Google Cloud Console |
| `ADMIN_EMAILS` | *(none)* | Comma-separated emails that become admins on sign-in |
| `DEFAULT_OWNER_EMAIL` | `owner@localhost` | Owner of pre-existing records |
| `ADMIN_PASSWORD` / `ADMIN_USER` | *(none)* / `admin` | Break-glass owner login (`/login/password`) and Basic auth for `/admin` |
| `COOKIE_SECURE` | `true` | `false` only for plain-HTTP setups |
| `SITE_NAME` | `Keystone Realty` | Name shown across the site |
| `PORT` / `HOST` / `DATA_DIR` | `3000` / `127.0.0.1` / `./data` | Where it listens and stores data |

## Layout

```
server.js              app + routes (public, sign-in, account, API, admin)
routes/manage.js       listing/inquiry management, shared by /dashboard (own data) and /admin (all data)
db.js                  every query; private data always takes an owner argument
lib/auth.js            sessions, cookies, login guards, cross-site request protection
lib/google.js          Google OAuth 2.0 / OpenID Connect + ID-token verification
lib/migrate.js         migration runner (with automatic backup)
migrations/            database migrations
views/                 page templates
public/                CSS (themes, animated gradient border), JS, images
tests/                 node:test suites
deploy/                Oracle server setup + deploy scripts
```

## Animated gradient border

Add `class="gradient-border"` to any element with a background. It is CSS only (a masked
`::before` ring whose gradient moves one full tile every 3.5 s), adds no size so the layout
never shifts, has light and dark colors (`--gb-1..3`), and stops under
`prefers-reduced-motion`. It is used on the **Sign in** buttons and the **dashboard header panel**.
