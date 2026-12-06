# Real estate website

A complete real estate listings site: home page with search, filterable listings with
pagination, property pages with photo galleries, inquiry/contact forms, and a
password-protected admin panel to manage listings, photos and inquiries.

- **Stack:** Node.js 22 + Express + EJS, SQLite (built into Node, no database server needed)
- **Hosting:** Oracle Cloud Always Free, auto-deployed by GitHub Actions. See **[DEPLOY.md](DEPLOY.md)**.

## Run on your computer

```bash
npm install
npm run seed                      # optional: sample listings
ADMIN_PASSWORD=secret npm run dev # http://localhost:3000, admin at /admin
```

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_PASSWORD` | *(none: admin disabled)* | Password for `/admin` |
| `ADMIN_USER` | `admin` | Username for `/admin` |
| `SITE_NAME` | `Keystone Realty` | Name shown across the site |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Where the app listens |
| `DATA_DIR` | `./data` | Database and uploaded photos |

## Layout

```
server.js            routes (public site + /admin)
db.js                database schema and queries
views/               page templates
public/              CSS, JS, images
scripts/seed.js      sample listings
deploy/              Oracle server setup + deploy scripts
.github/workflows/   automatic deploy on push to main
```
