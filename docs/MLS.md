# MLS listings integration

The platform pulls listings from an MLS through a **provider** chosen by configuration:

| `MLS_PROVIDER` | Source | Auth |
|---|---|---|
| `bridge` | Bridge Interactive (RESO Web API) | `MLS_ACCESS_TOKEN` (server token), `MLS_DATASET` |
| `trestle` | CoreLogic Trestle (RESO Web API) | `MLS_CLIENT_ID` + `MLS_CLIENT_SECRET` (OAuth) |
| `spark` | FBS Spark replication (RESO Web API) | `MLS_ACCESS_TOKEN` |
| `reso` | Any other RESO Web API (OData) server | `MLS_BASE_URL` + either OAuth (`MLS_CLIENT_ID`, `MLS_CLIENT_SECRET`, `MLS_TOKEN_URL`, optional `MLS_SCOPE`) or `MLS_ACCESS_TOKEN` |
| `file` | A JSON file of RESO records (`MLS_FILE`), for demos | none |
| `rets` | Not supported: RETS is retired by RESO. The app says so and asks for RESO Web API access. | |

Switching provider is a settings change and a redeploy; no code changes.

MLS data stays in its own tables (`mls_*`). It is never written into our own listings,
properties or units. Staff can **link** an MLS listing to a property or unit they manage
(`/app/mls/listings/:id`); syncs never change that link or our records.

## Settings

Credentials are secrets and come only from environment variables. In production, add them
in GitHub → Settings → Secrets and variables → Actions, and the deploy writes them to the server:

| Name | Type | Example |
|---|---|---|
| `MLS_PROVIDER` | variable | `trestle` |
| `MLS_NAME` | variable | `Austin Board of REALTORS®` (shown in attributions) |
| `MLS_BOARD` | variable | `reso-default`, or the name of a file in `config/mls-boards/` |
| `MLS_BASE_URL` | variable | only for `reso` (e.g. `https://api.example-mls.com/odata`) |
| `MLS_DATASET` | variable | only for `bridge` (e.g. `actris`) |
| `MLS_TOKEN_URL`, `MLS_SCOPE` | variable | only for `reso` with OAuth |
| `MLS_CLIENT_ID`, `MLS_CLIENT_SECRET` | **secret** | from the provider |
| `MLS_ACCESS_TOKEN` | **secret** | from the provider |
| `MLS_WEBHOOK_SECRET` | **secret** | any long random string, if the provider sends webhooks |
| `MLS_SYNC_MINUTES` | variable | `30` (default); `0` turns the schedule off |
| `MLS_FULL_SYNC_DAYS` | variable | `7` (default) |

Several feeds on one server: `MLS_FEEDS=austin,denver`, then `MLS_AUSTIN_PROVIDER`,
`MLS_AUSTIN_CLIENT_ID` and so on (set these on the server's `realestate.env`; the deploy
workflow passes the single-feed names).

Secrets are never logged, stored in the database or shown on any page. Errors name the URL
path only (no query strings, which some providers use for tokens), and credentials are sent
only to the feed's own host, never to photo CDNs.

## Field mapping per board

`config/mls-boards/reso-default.json` maps the RESO Data Dictionary to our fields and holds
the board's rules. To adjust one board, create `config/mls-boards/<board>.json` with only the
parts that differ (it is merged over the default) and set `MLS_BOARD=<board>`:

```json
{
  "fields": { "living_area_sqft": ["AboveGradeFinishedArea", "LivingArea"] },
  "statusMap": { "Temp Off Market": "withdrawn" },
  "display": {
    "publicStatuses": ["active", "under_contract", "pending"],
    "signedInStatuses": ["active", "under_contract", "pending", "sold"],
    "prohibitedFields": ["days_on_market", "list_agent_name"],
    "attribution": "Listing provided by {office} ({agent}).",
    "disclaimer": "…the board's required disclaimer…"
  },
  "photos": { "cache": false },
  "retention": { "inactiveDays": 180 }
}
```

A mapping entry is a field name, a list of alternatives (first non-empty wins), or
`{"join": [...]}`, `{"sum": [...]}`, `{"half": field}`, `{"acresToSqft": field}`.

## Sync

* **Incremental:** `ModificationTimestamp ge <cursor>`, ordered by timestamp and key, paged with
  `@odata.nextLink` (or `$skip`). The cursor is saved after every page, so an outage resumes
  where it stopped. Re-delivered records are recognised and ignored; an older version never
  overwrites a newer one.
* **Full resync:** the first sync, every `MLS_FULL_SYNC_DAYS`, or on request. Listings no longer in
  the feed are **deleted**, with their history and cached photos (license terms). If any record
  could not be read, nothing is deleted and the run is marked *partial*.
* **Deletions** the feed announces (`StandardStatus` = `Delete`) are applied immediately.
* **Status history:** every status or price change is recorded (`mls_status_history`) for days on
  market and price-change reporting. Lifecycle: coming soon, active, under contract, pending,
  sold, withdrawn, expired.
* **Photos** are downloaded, resized (max 1600 px) with 480 px thumbnails, and served from our
  storage, unless the board sets `"photos": {"cache": false}`; then they are shown from the MLS's
  own host.
* **Retention:** sold, withdrawn and expired listings are deleted `retention.inactiveDays` after
  their last change; the access log is kept `retention.accessLogDays`.
* **Schedule:** inside the app every `MLS_SYNC_MINUTES`. Manually: `npm run mls:sync`
  (`-- --full`, `-- --feed=key`, `-- --status`), or **Sync now / Full resync** on `/app/mls`.
* **Webhooks:** `POST /webhooks/mls/<feed key>` with header
  `X-MLS-Signature: sha256=<hex HMAC-SHA256 of the body with MLS_WEBHOOK_SECRET>` starts a sync
  within seconds. The default feed's key is `default`.

### Errors, backoff and alerts

| Problem | What happens |
|---|---|
| Rate limit (429/503) | Waits for `Retry-After`, retries with exponential backoff and jitter (5 attempts) |
| Server/network errors | Retried with backoff; then the run fails (or is *partial* if pages were stored) |
| Expired token | A new OAuth token is fetched once, then the request is retried |
| Rejected credentials | Run fails; next try in 6 hours; admins are alerted at once |
| Schema change | Unreadable records are skipped and counted; if most of a page is unreadable the sync stops |
| Repeated failures | Backoff 5 min → 6 h; admins alerted after 3 failures in a row |

Alerts go to the email outbox (`email_outbox`). No mail provider is connected yet, so messages
wait there; the dashboard shows how many.

`/app/mls` (admins and property managers) shows each feed's health, cursor, last error,
listing counts by status, photo cache state and the last runs.

## Display (IDX)

* Public pages (`/mls`) show only listings the MLS allows on the internet
  (`InternetEntireListingDisplayYN`) and only the board's `publicStatuses`; signed-in users see
  `signedInStatuses`. Withdrawn and expired listings are never shown to consumers.
* Withheld addresses (`InternetAddressDisplayYN`) are hidden, as are any `prohibitedFields`.
* Every result and listing shows the broker attribution, the source, the listing's last update
  and the board's disclaimer with the time of the last successful sync.
* Staff see every listing and field at `/app/mls/listings`; raw MLS records are never exposed.

## Search, saved searches and alerts

Search by address, city, ZIP or MLS number, type, status, price, beds and baths. Signed-in users
can save a search (`/mls/saved`) with instant, daily or no email alerts for new matches; alerts
include only listings that user may see.

## Market analytics and comps

`/app/mls/market` (staff and owners) and `GET /api/v1/mls/market`: median sale price, active and
pending inventory, months of supply, median days on market, median price per sqft and
sale-to-list ratio for a city, ZIP and property type over 3–24 months.

Comps (`/api/v1/mls/comps?city=&beds=&sqft=&mode=sale|rent`): closed sales (or leases and active
rentals) from the last 12 months with bedrooms within 1 and size within 25%, ranked by
similarity, with an estimated value or rent that opens straight in the ROI calculator.

## Compliance log

Every search, listing view, market and comps request (web, workspace and API) is written to
`mls_access_log` (time, user, IP, channel, action, listing, result count). Every sync is in
`mls_sync_runs`. **Delete all data from this feed** on `/app/mls` removes a feed's listings,
history and photos when a license ends.

## Tests

`tests/mls.test.js` runs the real provider code against `tests/mls-fake-server.js`, which serves the
recorded RESO responses in `tests/fixtures/mls/`. It covers field mapping, the status lifecycle,
incremental sync and cursors, deletions (announced and by full resync), retries, token refresh,
rejected credentials (and that no secret reaches logs or the database), mid-sync outages, schema
changes, IDX display rules, linking, saved-search alerts, analytics and webhooks. No live MLS
credentials are needed.
