import express from "express";
import session from "express-session";
import helmet from "helmet";
import crypto from "node:crypto";
import dotenv from "dotenv";
import pg from "pg";
import connectPgSimple from "connect-pg-simple";

dotenv.config();
const app = express();
// Render terminates HTTPS at its proxy; trust the proxy so secure session cookies work.
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = process.env.BASE_URL;
const CLIENT_ID = process.env.DERIV_CLIENT_ID;
const REDIRECT_URI = BASE_URL ? `${BASE_URL}/auth/callback` : null;
const DATABASE_URL = process.env.DATABASE_URL || null;
const { Pool } = pg;
const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;
const PgSession = connectPgSimple(session);

const SESSION_SECRET = process.env.SESSION_SECRET;

if (!BASE_URL || !CLIENT_ID) {
  console.warn("OAuth is not fully configured: set BASE_URL and DERIV_CLIENT_ID.");
}
if (process.env.NODE_ENV === "production" && (!SESSION_SECRET || SESSION_SECRET.length < 32)) {
  throw new Error("Refusing to start: production requires SESSION_SECRET with at least 32 characters.");
}
if (!SESSION_SECRET) {
  throw new Error("SESSION_SECRET is required. Set a long random secret before starting the service.");
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json());
app.use(session({
  name: "deriv_hybrid.sid",
  store: pool ? new PgSession({ pool, tableName: "user_sessions", createTableIfMissing: true, pruneSessionInterval: 15 * 60 }) : undefined,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 8 * 60 * 60 * 1000 }
}));
app.use(express.static("public"));

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();

app.get("/api/config", (_req, res) => res.json({
  configured: Boolean(BASE_URL && CLIENT_ID),
  redirectUri: REDIRECT_URI,
  persistentSessions: Boolean(pool),
  realTradingEnabled: Boolean(pool)
}));

app.get("/auth/login", (req, res) => {
  if (!CLIENT_ID || !REDIRECT_URI) return res.status(503).send("OAuth is not configured. Set DERIV_CLIENT_ID and BASE_URL.");
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(32));
  req.session.oauth = { verifier, state, createdAt: Date.now() };
  const challenge = b64url(sha256(verifier));
  const u = new URL("https://auth.deriv.com/oauth2/auth");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("redirect_uri", REDIRECT_URI);
  u.searchParams.set("scope", "trade");
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  res.redirect(u.toString());
});

app.get("/auth/callback", async (req, res) => {
  const { code, state, error } = req.query;
  const saved = req.session.oauth;
  delete req.session.oauth;
  if (error) return res.status(400).send(`Deriv authorisation failed: ${String(error)}`);
  if (!code || !saved || !state || state !== saved.state || Date.now() - saved.createdAt > 10 * 60 * 1000) {
    return res.status(400).send("OAuth state validation failed or the authorisation code expired. Return to the app and connect again.");
  }
  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: String(code),
      redirect_uri: REDIRECT_URI,
      code_verifier: saved.verifier
    });
    const response = await fetch("https://auth.deriv.com/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) throw new Error(data.error_description || data.error || "Token exchange failed");
    // Token remains server-side in this session; it is never returned to browser JavaScript.
    req.session.derivToken = data.access_token;
    req.session.tokenExpiresAt = Date.now() + Number(data.expires_in || 0) * 1000;
    res.redirect("/?connected=1");
  } catch (e) {
    res.status(502).send(`Could not complete Deriv OAuth: ${String(e.message || e)}`);
  }
});

function requireAuth(req, res, next) {
  if (!req.session.derivToken) return res.status(401).json({ error: "Connect your Deriv account first." });
  if (req.session.tokenExpiresAt && Date.now() >= req.session.tokenExpiresAt) {
    delete req.session.derivToken;
    return res.status(401).json({ error: "Deriv authorisation expired. Reconnect with OAuth." });
  }
  next();
}

app.get("/api/session", (req, res) => res.json({
  connected: Boolean(req.session.derivToken),
  expiresAt: req.session.tokenExpiresAt || null
}));

app.get("/api/accounts", requireAuth, async (req, res) => {
  try {
    const r = await fetch("https://api.derivws.com/trading/v1/options/accounts", {
      headers: { Authorization: `Bearer ${req.session.derivToken}` }
    });
    const j = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: j.errors?.[0]?.message || "Could not load accounts." });
    const raw = j.data?.accounts || j.data || [];
    const accounts = (Array.isArray(raw) ? raw : []).map(a => {
      const accountType = String(a.account_type || (a.is_virtual === true ? "demo" : a.is_virtual === false ? "real" : "unknown")).toLowerCase();
      return { accountId: a.account_id || a.id, accountType, currency: a.currency, balance: a.balance, isVirtual: accountType === "demo" };
    }).filter(a => a.accountId && ["demo", "real"].includes(a.accountType));
    res.json({ accounts });
  } catch {
    res.status(502).json({ error: "Deriv account service could not be reached." });
  }
});

app.post("/api/accounts/:accountId/otp", requireAuth, async (req, res) => {
  const accountId = String(req.params.accountId || "");
  const requestedType = String(req.body?.accountType || "").toLowerCase();
  const confirmReal = req.body?.confirmReal === true;
  if (!accountId || !["demo", "real"].includes(requestedType)) return res.status(400).json({ error: "A valid account ID and account type are required." });
  if (requestedType === "real" && !confirmReal) return res.status(403).json({ error: "Real-account connection requires explicit confirmation." });
  if (requestedType === "real" && !pool) return res.status(503).json({ error: "Real-account execution is disabled until persistent database storage is configured." });
  try {
    const list = await fetch("https://api.derivws.com/trading/v1/options/accounts", { headers: { Authorization: `Bearer ${req.session.derivToken}` } });
    const lj = await list.json();
    if (!list.ok) return res.status(list.status).json({ error: "Could not verify account type." });
    const raw = lj.data?.accounts || lj.data || [];
    const match = (Array.isArray(raw) ? raw : []).find(a => String(a.account_id || a.id) === accountId);
    const actualType = String(match?.account_type || (match?.is_virtual === true ? "demo" : match?.is_virtual === false ? "real" : "unknown")).toLowerCase();
    if (!match || actualType !== requestedType) return res.status(403).json({ error: "Safety block: selected account type could not be verified." });
    const r = await fetch(`https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`, { method: "POST", headers: { Authorization: `Bearer ${req.session.derivToken}` } });
    const j = await r.json();
    if (!r.ok || !j.data?.url) return res.status(r.status || 502).json({ error: j.errors?.[0]?.message || "Could not create account WebSocket session." });
    const expectedPath = requestedType === "real" ? "/ws/real" : "/ws/demo";
    if (!j.data.url.includes(expectedPath)) return res.status(403).json({ error: "Safety block: Deriv returned an unexpected account endpoint." });
    res.json({ url: j.data.url, accountType: actualType });
  } catch {
    res.status(502).json({ error: "Could not obtain an authenticated WebSocket session." });
  }
});

app.post("/auth/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("*", (_req, res) => res.sendFile(process.cwd() + "/public/index.html"));
app.listen(PORT, () => console.log(`Deriv Hybrid running on port ${PORT}; persistent sessions: ${Boolean(pool)}`));

process.on("SIGTERM", async () => {
  if (pool) await pool.end().catch(() => {});
  process.exit(0);
});
