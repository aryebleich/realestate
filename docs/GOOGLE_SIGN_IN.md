# Setting up Google sign-in

Google sign-in needs a **client ID** and **client secret** from Google Cloud Console.
They are read from environment variables and are never stored in this repository.

> Google only accepts redirect URIs on `http://localhost` or on a real domain with
> **HTTPS**. A bare IP address (`http://140.238.12.34`) is not allowed. So for the live
> site, finish DEPLOY.md step 6 (domain + HTTPS) first.

## Redirect URIs to register

| Where | Authorized JavaScript origin | Authorized redirect URI |
|---|---|---|
| Local | `http://localhost:3000` | `http://localhost:3000/auth/google/callback` |
| Production | `https://yourdomain.com` | `https://yourdomain.com/auth/google/callback` |
| Production (www) | `https://www.yourdomain.com` | `https://www.yourdomain.com/auth/google/callback` |

The app always sends `PUBLIC_BASE_URL + /auth/google/callback`. Production uses
`https://<DOMAIN>` (the `DOMAIN` variable), so the first production row is the one
that matters. The `www` row is optional.

## Step by step

1. Open <https://console.cloud.google.com/> and sign in.
2. **Create a project:** project picker (top left) → **New project** → name it
   `realestate-site` → **Create**, then select it.
3. **Branding / consent screen:** menu ☰ → **APIs & Services → OAuth consent screen**
   (on newer consoles: **Google Auth Platform → Branding**) → **Get started**.
   - App name: your site name. User support email: your email.
   - Audience: **External**.
   - Contact email: your email → **Create**.
4. **Data access (scopes):** only `openid`, `.../auth/userinfo.email` and
   `.../auth/userinfo.profile` are used. These are basic scopes, so Google does not
   need to review the app.
5. **Create the client:** **APIs & Services → Credentials → Create credentials →
   OAuth client ID** (or **Google Auth Platform → Clients → Create client**).
   - Application type: **Web application**. Name: `realestate web`.
   - **Authorized JavaScript origins:** add the origins from the table.
   - **Authorized redirect URIs:** add the redirect URIs from the table, exactly as shown.
   - **Create.** Copy the **Client ID** and **Client secret**.
6. **Publish:** **OAuth consent screen → Audience → Publish app** (status "In production").
   While it is in "Testing", only the test users you list can sign in.
7. **Give the values to the site:**
   - **Live site:** GitHub repo → **Settings → Secrets and variables → Actions**:
     - Secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
     - Variables: `DOMAIN` (e.g. `yourdomain.com`), `ADMIN_EMAILS` and
       `DEFAULT_OWNER_EMAIL` (your Gmail address)
     - Then **Actions → Deploy to Oracle Cloud → Run workflow**.
   - **Local:** copy `.env.example` to `.env`, fill it in, and run
     `node --env-file=.env server.js`.
8. Open `/login` → **Sign in with Google**.

## How it works (security)

- Authorization-code flow with **PKCE**, a one-time **state** (also bound to the browser
  with a short-lived cookie) and a **nonce**.
- The code is exchanged server-to-server. The **ID token is verified on the server**:
  its RS256 signature is checked against Google's published keys, along with the
  issuer, the audience (your client ID), the expiry, the nonce, and `email_verified`.
- Users are matched or created by **verified email**.
- The session is a random 256-bit token in a `__Host-sid` cookie with **HttpOnly,
  Secure, SameSite=Lax**. Only its SHA-256 hash is stored in the database. Sign-out
  deletes it on the server.

## Troubleshooting

| Error | Fix |
|---|---|
| `redirect_uri_mismatch` | The URI in the error must be listed exactly (scheme, host, port, path) under Authorized redirect URIs. Check `PUBLIC_BASE_URL` / `DOMAIN`. |
| `access_denied` / "app not verified" | Publish the app (step 6), or add yourself as a test user. |
| Back on the login page with "Sign-in expired" | Took over 10 minutes, or cookies are blocked. Try again. |
| Signed in but immediately signed out on localhost in Safari | Set `COOKIE_SECURE=false` in `.env` (local only). |
