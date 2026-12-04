# Deriv Volatility Hybrid — starter build

An iPhone-first, demo-only Deriv Options application. This is a starter implementation, not a validated profitable trading system.

## Important safety status

- OAuth tokens are held in the server-side session, not browser local storage.
- OAuth uses Authorization Code + PKCE and validates `state`.
- The server filters accounts to demo/virtual accounts and rejects OTP requests for non-demo accounts.
- The OTP URL must resolve to `/ws/demo`; otherwise the app blocks the connection.
- Auto execution is disabled until you manually enable it.
- Stake is capped at 10 account-currency units in the initial prototype.
- Daily loss stop is set to 10 account-currency units in the prototype.
- The signal engine is a transparent heuristic, not machine learning and not evidence of a profitable edge.
- Test carefully on demo. The app is not ready for real-money use.

## 1. Register the OAuth app with Deriv

Create an OAuth 2.0 application in your Deriv developer settings. Register the exact redirect URI:

`https://YOUR-DOMAIN/auth/callback`

Request only the `trade` scope for this prototype. Copy the client ID.

## 2. Deploy

Requires Node.js 20+.

```bash
npm install
cp .env.example .env
```

Set:
- `BASE_URL` to the public HTTPS URL of the deployed app.
- `DERIV_CLIENT_ID` to your Deriv OAuth client ID.
- `SESSION_SECRET` to a long random secret.

Then run:

```bash
npm start
```

For iPhone use, deploy to an HTTPS Node host and open the public URL in Safari. Add it to the Home Screen if desired.

## 3. Connect

1. Open the app URL.
2. Tap **Connect Deriv with OAuth**.
3. Sign in at Deriv and approve the requested scope.
4. The app retrieves Options accounts and displays only verified demo accounts.
5. It requests a one-time WebSocket URL and verifies that it is the demo endpoint.
6. It loads active Volatility Index symbols and subscribes to live ticks.

## 4. Current prototype limits / next engineering tasks

This initial version establishes the OAuth and demo connection path, market stream, simple 1-minute candle aggregation, a preliminary hybrid heuristic and guarded proposal/buy flow.

Before relying on auto execution, the following must be completed and tested:
- Verify the exact Options account-list response schema against the live account.
- Verify contract availability with `contracts_for` per selected symbol; the prototype currently relies on proposal rejection to report unsupported contracts.
- Add a true historical candle bootstrap into the candle buffer (the current prototype requests candles but needs the response parser completed).
- Add a robust rolling out-of-sample backtest, fees/payout-aware expectancy, calibration and drawdown analysis.
- Add persistent trade journal storage, reconnect handling, request correlation and subscription cleanup.
- Add server-side production session storage, CSRF protections for app routes, rate limiting, audit logs and deployment secrets.
- Reconcile open positions on reconnect and enforce the daily loss stop from account-level closed P/L.
- Add tests for every risk guard and verify the exact minimum stake, contract types and duration rules returned by Deriv.

## API flow

- OAuth: `https://auth.deriv.com/oauth2/auth` and `/oauth2/token`
- Options accounts: `GET https://api.derivws.com/trading/v1/options/accounts`
- Demo OTP: `POST /trading/v1/options/accounts/{accountId}/otp`
- Public market data: Deriv Options public WebSocket
- Authenticated trading: OTP-provided demo WebSocket

Read current official docs before deployment: https://developers.deriv.com/docs/
