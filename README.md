# Volatility Analytics Hub — starter build

An iPhone-first Deriv Options workspace with Analysis, Backtest and Execution tabs. This remains an experimental trading prototype, not a validated profitable trading system.

## Repository layout

- `server.js` — Node.js / Express backend and OAuth callback. Keep at repository root because the Render start command runs it directly.
- `package.json` — dependencies and start scripts. Keep at repository root.
- `public/index.html` — browser entry page.
- `public/app.js` — browser-side application logic.
- `public/style.css` — browser styles.
- `public/manifest.webmanifest` — installable web-app metadata.
- `.env.example` — placeholder environment-variable template only.
- `.gitignore` — prevents local secrets and generated files from being committed.

Only files intended to be downloaded by a visitor's browser belong in `public/`. Never place OAuth secrets, access tokens, private keys, or server configuration in that folder.

## Important safety status

- OAuth tokens are held in the server-side session, not browser local storage.
- OAuth uses Authorization Code + PKCE and validates `state`.
- The server filters accounts to demo/virtual accounts and rejects OTP requests for non-demo accounts.
- The OTP URL must resolve to `/ws/demo`; otherwise the app blocks the connection.
- Auto execution is disabled until you manually enable it.
- Stake is capped at 10 account-currency units in the initial prototype.
- Daily loss stop is set to 10 account-currency units in the prototype.
- The signal engine is a transparent heuristic, not machine learning and not evidence of a profitable edge.
- This version is demo-only and is not ready for real-money use.

## 1. Register the OAuth application

Create an OAuth 2.0 application in your Deriv developer settings. Register the exact redirect URI:

`https://YOUR-RENDER-SERVICE.onrender.com/auth/callback`

Request only the permissions required by the prototype. Copy the OAuth client ID.

## 2. Deploy on Render

Use a **Web Service** with:
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Root directory: leave blank

Requires Node.js 20+.

Set these environment variables in Render (do not commit real values to GitHub):
- `BASE_URL` — the public HTTPS URL assigned to this Render service, without a trailing slash.
- `DERIV_CLIENT_ID` — your OAuth application client ID.
- `SESSION_SECRET` — a long, random secret used to sign sessions.
- `NODE_ENV` — set to `production`.

The OAuth callback is derived automatically as `BASE_URL/auth/callback`. Use that exact value in the OAuth application's redirect URL.

For local development only:

```bash
npm install
cp .env.example .env
npm start
```

Replace the placeholders in your local `.env` file. Never commit `.env`.

## 3. Connect

1. Open the deployed HTTPS URL.
2. Tap **Connect account with OAuth**.
3. Sign in at Deriv and approve the requested scope.
4. The app retrieves Options accounts and displays only verified demo accounts.
5. It requests a one-time WebSocket URL and verifies that it is the demo endpoint.
6. It loads active Volatility Index symbols and subscribes to live ticks.

## 4. Prototype limits and engineering work still required

This version establishes OAuth, account-type-verified demo/real WebSocket connection paths, market streaming, historical tick replay, payout-ratio calibration from captured Deriv proposals, device-local paper-trade records, a preliminary hybrid heuristic and a guarded proposal/buy flow.

Before relying on automated execution, the following must be completed and tested:
- Verify the exact Options account-list response schema against the live account.
- Verify contract availability with `contracts_for` per selected symbol; the prototype currently relies on proposal rejection to report unsupported contracts.
- Add robust historical candle parsing and verify the history bootstrap.
- The current backtest uses historical ticks for entry/expiry replay and a median payout-to-stake ratio from actual proposal quotes captured by the app. Results are modelled estimates, not exact historical contract payouts. Exact historical replay requires timestamp-matched historical proposal quotes, which this app does not currently have.\n- Quote snapshots and paper-trade records are stored in browser IndexedDB on the device; clearing browser data removes this research history.\n- Add a rolling out-of-sample backtest, walk-forward validation, confidence intervals, strategy parameter stability checks and independent payout calibration.
- Add server-side durable trade-journal storage, reconnect handling, request correlation and subscription cleanup.
- Add production session storage, CSRF protections for app routes, rate limiting and audit logs.
- Reconcile open positions on reconnect and enforce daily loss limits from account-level closed P/L.
- Add automated tests for every risk guard and verify minimum stake, contract types and duration rules returned by Deriv.

## API flow

- OAuth: `https://auth.deriv.com/oauth2/auth` and `/oauth2/token`
- Options accounts: `GET https://api.derivws.com/trading/v1/options/accounts`
- Demo OTP: `POST /trading/v1/options/accounts/{accountId}/otp`
- Public market data: Deriv Options public WebSocket
- Authenticated trading: OTP-provided demo WebSocket

Read the current official documentation before deployment: https://developers.deriv.com/docs/
