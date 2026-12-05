import express from "express";
import session from "express-session";
import helmet from "helmet";
import crypto from "node:crypto";
import dotenv from "dotenv";
import pg from "pg";
import connectPgSimple from "connect-pg-simple";
import WebSocket from "ws";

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
const gateways = new Map();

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
  realTradingEnabled: false,
  realExecutionGatewayReady: false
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


// Durable risk ledger. Records are scoped to the authenticated browser session and Deriv account.
async function ensureRiskSchema() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS risk_daily (
      session_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      trade_date DATE NOT NULL,
      realized_pnl NUMERIC(18,8) NOT NULL DEFAULT 0,
      trade_count INTEGER NOT NULL DEFAULT 0,
      open_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, account_id, trade_date)
    );
    CREATE TABLE IF NOT EXISTS risk_reservations (
      id UUID PRIMARY KEY,
      session_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      trade_date DATE NOT NULL,
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('CALL','PUT')),
      stake NUMERIC(18,8) NOT NULL,
      contract_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('reserved','open','settled','released')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      settled_at TIMESTAMPTZ,
      pnl NUMERIC(18,8)
    );
    ALTER TABLE risk_reservations ADD COLUMN IF NOT EXISTS client_order_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS risk_reservations_idempotency_idx ON risk_reservations(session_id,client_order_id) WHERE client_order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS risk_reservations_session_account_idx
      ON risk_reservations(session_id, account_id, trade_date);
    CREATE TABLE IF NOT EXISTS execution_settings (
      session_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      fixed_stake NUMERIC(18,8) NOT NULL DEFAULT 1,
      max_open_trades INTEGER NOT NULL DEFAULT 1 CHECK (max_open_trades BETWEEN 1 AND 5),
      real_money_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      daily_loss_limit NUMERIC(18,8) NOT NULL DEFAULT 10 CHECK (daily_loss_limit BETWEEN 0.5 AND 1000),
      max_trades_per_period INTEGER NOT NULL DEFAULT 20 CHECK (max_trades_per_period BETWEEN 1 AND 100),
      trade_period_minutes INTEGER NOT NULL DEFAULT 1440 CHECK (trade_period_minutes BETWEEN 15 AND 1440),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (session_id, account_id)
    );
    ALTER TABLE execution_settings ADD COLUMN IF NOT EXISTS daily_loss_limit NUMERIC(18,8) NOT NULL DEFAULT 10;
    ALTER TABLE execution_settings ADD COLUMN IF NOT EXISTS max_trades_per_period INTEGER NOT NULL DEFAULT 20;
    ALTER TABLE execution_settings ADD COLUMN IF NOT EXISTS trade_period_minutes INTEGER NOT NULL DEFAULT 1440;
  `);
}
const utcDate = () => new Date().toISOString().slice(0,10);

app.get("/api/execution-settings/:accountId", requireAuth, async (req,res) => {
  if (!pool) return res.status(503).json({error:"Persistent settings database is unavailable."});
  try {
    const accountId=String(req.params.accountId);
    const q=await pool.query("SELECT fixed_stake,max_open_trades,real_money_enabled,daily_loss_limit,max_trades_per_period,trade_period_minutes FROM execution_settings WHERE session_id=$1 AND account_id=$2",[req.sessionID,accountId]);
    const r=q.rows[0]||{fixed_stake:1,max_open_trades:1,real_money_enabled:false,daily_loss_limit:10,max_trades_per_period:20,trade_period_minutes:1440};
    res.json({fixedStake:Number(r.fixed_stake),maxOpenTrades:Number(r.max_open_trades),realMoneyEnabled:Boolean(r.real_money_enabled),dailyLossLimit:Number(r.daily_loss_limit),maxTradesPerPeriod:Number(r.max_trades_per_period),tradePeriodMinutes:Number(r.trade_period_minutes)});
  } catch { res.status(500).json({error:"Could not load execution settings."}); }
});

app.post("/api/execution-settings/:accountId", requireAuth, async (req,res) => {
  if (!pool) return res.status(503).json({error:"Persistent settings database is unavailable."});
  const accountId=String(req.params.accountId);
  const fixedStake=Number(req.body?.fixedStake);
  const maxOpenTrades=Number(req.body?.maxOpenTrades);
  const realMoneyEnabled=req.body?.realMoneyEnabled===true;
  const dailyLossLimit=Number(req.body?.dailyLossLimit??10);
  const maxTradesPerPeriod=Number(req.body?.maxTradesPerPeriod??20);
  const tradePeriodMinutes=Number(req.body?.tradePeriodMinutes??1440);
  if (!accountId || !Number.isFinite(fixedStake) || fixedStake<0.35 || fixedStake>10 || !Number.isInteger(maxOpenTrades) || maxOpenTrades<1 || maxOpenTrades>5 || !Number.isFinite(dailyLossLimit) || dailyLossLimit<0.5 || dailyLossLimit>1000 || !Number.isInteger(maxTradesPerPeriod) || maxTradesPerPeriod<1 || maxTradesPerPeriod>100 || ![15,30,60,240,1440].includes(tradePeriodMinutes))
    return res.status(400).json({error:"Stake must be 0.35–10; simultaneous trades 1–5; daily loss limit 0.5–1000; trades per period 1–100; period must be 15, 30, 60, 240 or 1440 minutes."});
  try {
    const accountsResponse=await fetch("https://api.derivws.com/trading/v1/options/accounts",{headers:{Authorization:`Bearer ${req.session.derivToken}`}});
    const accountsJson=await accountsResponse.json();
    const raw=accountsJson.data?.accounts||accountsJson.data||[];
    const account=(Array.isArray(raw)?raw:[]).find(x=>String(x.account_id||x.id)===accountId);
    const accountType=String(account?.account_type||(account?.is_virtual===true?"demo":account?.is_virtual===false?"real":"unknown")).toLowerCase();
    if(!account || !["demo","real"].includes(accountType)) return res.status(403).json({error:"Account ownership could not be verified."});
    if(accountType!=="real" && realMoneyEnabled) return res.status(400).json({error:"Real-money mode can only be enabled on a verified real account."});
    await pool.query(`INSERT INTO execution_settings(session_id,account_id,fixed_stake,max_open_trades,real_money_enabled,daily_loss_limit,max_trades_per_period,trade_period_minutes,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW())
      ON CONFLICT(session_id,account_id) DO UPDATE SET fixed_stake=EXCLUDED.fixed_stake,max_open_trades=EXCLUDED.max_open_trades,real_money_enabled=EXCLUDED.real_money_enabled,daily_loss_limit=EXCLUDED.daily_loss_limit,max_trades_per_period=EXCLUDED.max_trades_per_period,trade_period_minutes=EXCLUDED.trade_period_minutes,updated_at=NOW()`,
      [req.sessionID,accountId,fixedStake,maxOpenTrades,realMoneyEnabled,dailyLossLimit,maxTradesPerPeriod,tradePeriodMinutes]);
    res.json({saved:true,fixedStake,maxOpenTrades,realMoneyEnabled,dailyLossLimit,maxTradesPerPeriod,tradePeriodMinutes});
  } catch(e) { res.status(502).json({error:e.message||"Could not save execution settings."}); }
});

app.get("/api/risk/:accountId", requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({error:"Persistent risk database is unavailable."});
  try {
    const accountId = String(req.params.accountId);
    const q = await pool.query(
      "SELECT realized_pnl, trade_count, open_count FROM risk_daily WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",
      [req.sessionID, accountId, utcDate()]
    );
    const row = q.rows[0] || {realized_pnl:0,trade_count:0,open_count:0};
    const cfg=await pool.query("SELECT fixed_stake,max_open_trades,real_money_enabled,daily_loss_limit,max_trades_per_period,trade_period_minutes FROM execution_settings WHERE session_id=$1 AND account_id=$2",[req.sessionID,accountId]); const setting=cfg.rows[0]||{fixed_stake:1,max_open_trades:1,real_money_enabled:false,daily_loss_limit:10,max_trades_per_period:20,trade_period_minutes:1440}; const period=await pool.query("SELECT COUNT(*)::int AS n FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND created_at>=NOW()-($3::text||' minutes')::interval AND status<>'released'",[req.sessionID,accountId,Number(setting.trade_period_minutes)]); res.json({date:utcDate(),realizedPnl:Number(row.realized_pnl),tradeCount:Number(row.trade_count),openCount:Number(row.open_count),fixedStake:Number(setting.fixed_stake),maxStake:10,dailyLossLimit:Number(setting.daily_loss_limit),maxTradesPerPeriod:Number(setting.max_trades_per_period),tradePeriodMinutes:Number(setting.trade_period_minutes),periodTradeCount:Number(period.rows[0]?.n||0),maxOpenTrades:Number(setting.max_open_trades),realMoneyEnabled:Boolean(setting.real_money_enabled)});
  } catch {
    res.status(500).json({error:"Could not load persistent risk state."});
  }
});

app.post("/api/risk/reserve", requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({error:"Persistent risk database is unavailable."});
  const accountId=String(req.body?.accountId||"");
  const stake=Number(req.body?.stake);
  const symbol=String(req.body?.symbol||"");
  const direction=String(req.body?.direction||"").toUpperCase();
  if (!accountId || !symbol || !["CALL","PUT"].includes(direction) || !Number.isFinite(stake) || stake<=0 || stake>10)
    return res.status(400).json({error:"Invalid risk reservation. Stake must be above zero and no more than 10 account units."});
  const accountResponse=await fetch("https://api.derivws.com/trading/v1/options/accounts",{headers:{Authorization:`Bearer ${req.session.derivToken}`}});
  const accountJson=await accountResponse.json();
  const accountList=accountJson.data?.accounts||accountJson.data||[];
  const verifiedAccount=(Array.isArray(accountList)?accountList:[]).find(x=>String(x.account_id||x.id)===accountId);
  const verifiedType=String(verifiedAccount?.account_type||(verifiedAccount?.is_virtual===true?"demo":verifiedAccount?.is_virtual===false?"real":"unknown")).toLowerCase();
  if(!verifiedAccount || !["demo","real"].includes(verifiedType)) return res.status(403).json({error:"Account ownership/type verification failed."});
  if(verifiedType==="real") return res.status(423).json({error:"Real-money execution is locked until the server-side execution gateway, contract recovery and demo lifecycle tests are complete."});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const date=utcDate();
    const cfg=await client.query("SELECT fixed_stake,max_open_trades,real_money_enabled,daily_loss_limit,max_trades_per_period,trade_period_minutes FROM execution_settings WHERE session_id=$1 AND account_id=$2 FOR UPDATE",[req.sessionID,accountId]);
    const setting=cfg.rows[0]||{fixed_stake:1,max_open_trades:1,real_money_enabled:false,daily_loss_limit:10,max_trades_per_period:20,trade_period_minutes:1440};
    if (Math.abs(stake-Number(setting.fixed_stake))>0.000001) throw new Error("Trade blocked: stake differs from your saved fixed stake.");
    if (req.body?.accountType==="real") throw new Error("Real-money orders are locked until server-side execution gateway and recovery tests are complete.");
    await client.query(
      "INSERT INTO risk_daily(session_id,account_id,trade_date) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [req.sessionID,accountId,date]
    );
    const q=await client.query(
      "SELECT realized_pnl,trade_count,open_count FROM risk_daily WHERE session_id=$1 AND account_id=$2 AND trade_date=$3 FOR UPDATE",
      [req.sessionID,accountId,date]
    );
    const r=q.rows[0];
    if (Number(r.realized_pnl)<=-Number(setting.daily_loss_limit)) throw new Error("Configured daily loss limit reached. New trades are blocked.");
    const periodCount=await client.query("SELECT COUNT(*)::int AS n FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND created_at>=NOW()-($3::text||' minutes')::interval AND status<>'released'",[req.sessionID,accountId,Number(setting.trade_period_minutes)]);
    if (Number(periodCount.rows[0]?.n||0)>=Number(setting.max_trades_per_period)) throw new Error("Configured maximum trades per period reached. New trades are blocked.");
    if (Number(r.open_count)>=Number(setting.max_open_trades)) throw new Error("Maximum simultaneous trades reached. Wait for a contract to settle.");
    const id=crypto.randomUUID();
    await client.query(
      "INSERT INTO risk_reservations(id,session_id,account_id,trade_date,symbol,direction,stake,status) VALUES($1,$2,$3,$4,$5,$6,$7,'reserved')",
      [id,req.sessionID,accountId,date,symbol,direction,stake]
    );
    await client.query(
      "UPDATE risk_daily SET trade_count=trade_count+1,open_count=open_count+1 WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",
      [req.sessionID,accountId,date]
    );
    await client.query("COMMIT");
    res.json({reservationId:id,allowed:true});
  } catch(e) {
    await client.query("ROLLBACK").catch(()=>{});
    res.status(403).json({error:e.message||"Risk reservation rejected."});
  } finally { client.release(); }
});

app.post("/api/risk/:reservationId/release", requireAuth, async (req,res) => {
  if (!pool) return res.status(503).json({error:"Persistent risk database is unavailable."});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const q=await client.query(
      "UPDATE risk_reservations SET status='released' WHERE id=$1 AND session_id=$2 AND status='reserved' RETURNING account_id,trade_date",
      [req.params.reservationId,req.sessionID]
    );
    if(q.rowCount){
      await client.query(
        "UPDATE risk_daily SET open_count=GREATEST(0,open_count-1),trade_count=GREATEST(0,trade_count-1) WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",
        [req.sessionID,q.rows[0].account_id,q.rows[0].trade_date]
      );
    }
    await client.query("COMMIT");
    res.json({released:Boolean(q.rowCount)});
  } catch {
    await client.query("ROLLBACK").catch(()=>{});
    res.status(500).json({error:"Could not release risk reservation."});
  } finally {client.release();}
});

app.post("/api/risk/:reservationId/settle", requireAuth, async (req,res) => {
  if (!pool) return res.status(503).json({error:"Persistent risk database is unavailable."});
  const pnl=Number(req.body?.pnl);
  if(!Number.isFinite(pnl)) return res.status(400).json({error:"A valid settlement P/L is required."});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const q=await client.query(
      "UPDATE risk_reservations SET status='settled',settled_at=NOW(),pnl=$3 WHERE id=$1 AND session_id=$2 AND status IN ('reserved','open') RETURNING account_id,trade_date",
      [req.params.reservationId,req.sessionID,pnl]
    );
    if(q.rowCount){
      await client.query(
        "UPDATE risk_daily SET open_count=GREATEST(0,open_count-1),realized_pnl=realized_pnl+$4 WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",
        [req.sessionID,q.rows[0].account_id,q.rows[0].trade_date,pnl]
      );
    }
    await client.query("COMMIT");
    res.json({settled:Boolean(q.rowCount)});
  } catch {
    await client.query("ROLLBACK").catch(()=>{});
    res.status(500).json({error:"Could not persist trade settlement."});
  } finally {client.release();}
});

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


// Server-owned Deriv WebSocket gateway. Browser clients never receive the OTP URL.
let gatewayRequestId=1000;
function gatewayRequest(gateway,payload,timeoutMs=12000){
  return new Promise((resolve,reject)=>{
    if(!gateway?.ws || gateway.ws.readyState!==WebSocket.OPEN) return reject(new Error("Server trading gateway is disconnected."));
    const req_id=++gatewayRequestId;
    const timer=setTimeout(()=>{gateway.pending.delete(req_id);reject(new Error("Deriv request timed out."));},timeoutMs);
    gateway.pending.set(req_id,{resolve,reject,timer});
    gateway.ws.send(JSON.stringify({...payload,req_id}));
  });
}
async function fetchOwnedAccount(token,accountId){
  const response=await fetch("https://api.derivws.com/trading/v1/options/accounts",{headers:{Authorization:"Bearer "+token}});
  const json=await response.json();
  if(!response.ok) throw new Error(json.errors?.[0]?.message||"Could not verify Deriv account.");
  const raw=json.data?.accounts||json.data||[];
  const account=(Array.isArray(raw)?raw:[]).find(x=>String(x.account_id||x.id)===String(accountId));
  const type=String(account?.account_type||(account?.is_virtual===true?"demo":account?.is_virtual===false?"real":"unknown")).toLowerCase();
  if(!account||!["demo","real"].includes(type)) throw new Error("Selected account ownership or type could not be verified.");
  return {account,type};
}
async function settleGatewayContract(gateway,contract){
  if(!contract || !(contract.is_sold||contract.status==="sold"||contract.is_expired)) return;
  const pnl=Number(contract.profit);
  if(!Number.isFinite(pnl)) return;
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const q=await client.query("UPDATE risk_reservations SET status='settled',settled_at=NOW(),pnl=$3 WHERE session_id=$1 AND contract_id=$2 AND status='open' RETURNING account_id,trade_date",[gateway.sessionId,String(contract.contract_id),pnl]);
    if(q.rowCount) await client.query("UPDATE risk_daily SET open_count=GREATEST(0,open_count-1),realized_pnl=realized_pnl+$4 WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",[gateway.sessionId,q.rows[0].account_id,q.rows[0].trade_date,pnl]);
    await client.query("COMMIT");
    gateway.lastSettlements.unshift({contractId:String(contract.contract_id),pnl,status:pnl>=0?"WON":"LOST",at:Date.now()});
    gateway.lastSettlements=gateway.lastSettlements.slice(0,30);
  }catch(e){await client.query("ROLLBACK").catch(()=>{});console.error("Gateway settlement persistence failed:",e.message);}
  finally{client.release();}
}
function attachGatewayEvents(gateway){
  gateway.ws.on("message",raw=>{
    let msg;try{msg=JSON.parse(raw.toString());}catch{return;}
    if(msg.req_id && gateway.pending.has(msg.req_id)){
      const pending=gateway.pending.get(msg.req_id);gateway.pending.delete(msg.req_id);clearTimeout(pending.timer);
      if(msg.error) pending.reject(new Error(msg.error.message||"Deriv request failed."));
      else pending.resolve(msg);
    }
    if(msg.msg_type==="proposal_open_contract"&&msg.proposal_open_contract){
      settleGatewayContract(gateway,msg.proposal_open_contract).catch(()=>{});
    }
  });
  gateway.ws.on("close",()=>{
    gateway.connected=false;
    for(const [id,p] of gateway.pending){clearTimeout(p.timer);p.reject(new Error("Deriv gateway disconnected."));gateway.pending.delete(id);}
    if(gateways.get(gateway.sessionId)===gateway) gateways.delete(gateway.sessionId);
  });
  gateway.ws.on("error",()=>{gateway.connected=false;});
}
async function reconcileGatewayPortfolio(gateway,contracts){
  const live=(contracts||[]).filter(x=>x.contract_id!==undefined);
  const liveIds=new Set(live.map(x=>String(x.contract_id)));
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    await client.query("INSERT INTO risk_daily(session_id,account_id,trade_date) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[gateway.sessionId,gateway.accountId,utcDate()]);
    const existing=await client.query("SELECT id,contract_id,status,trade_date FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND status IN ('reserved','open') ORDER BY created_at",[gateway.sessionId,gateway.accountId]);
    for(const row of existing.rows){
      if(row.contract_id && liveIds.has(String(row.contract_id))) continue;
      // Unknown reservations are retained as fail-closed locks until Deriv confirms their outcome.
    }
    for(const contract of live){
      const id=String(contract.contract_id);
      const known=existing.rows.some(x=>String(x.contract_id||"")===id);
      if(!known){
        const reservationId=crypto.randomUUID();
        const stake=Number(contract.buy_price||contract.buy_price_amount||0);
        await client.query("INSERT INTO risk_reservations(id,session_id,account_id,trade_date,symbol,direction,stake,contract_id,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'open')",
          [reservationId,gateway.sessionId,gateway.accountId,utcDate(),String(contract.underlying||"UNKNOWN"),"CALL",Math.max(0,stake),id]);
      }
    }
    const count=await client.query("SELECT COUNT(*)::int AS n FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND status IN ('reserved','open')",[gateway.sessionId,gateway.accountId]);
    await client.query("UPDATE risk_daily SET open_count=GREATEST(open_count,$4) WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",[gateway.sessionId,gateway.accountId,utcDate(),Number(count.rows[0].n)]);
    await client.query("COMMIT");
    gateway.reconciled=true;
    gateway.openContracts=live.map(x=>({contractId:String(x.contract_id),symbol:x.underlying||"",buyPrice:Number(x.buy_price||0)}));
    for(const c of live) gatewayRequest(gateway,{proposal_open_contract:1,contract_id:Number(c.contract_id),subscribe:1}).catch(()=>{});
    // Query tracked contracts absent from the active portfolio. Settle only when Deriv confirms closure.
    for(const row of existing.rows){
      if(!row.contract_id || liveIds.has(String(row.contract_id))) continue;
      try{
        const status=await gatewayRequest(gateway,{proposal_open_contract:1,contract_id:Number(row.contract_id),subscribe:1});
        if(status.proposal_open_contract) await settleGatewayContract(gateway,status.proposal_open_contract);
      }catch{
        // Keep unresolved reservations locked. Never infer a settlement from absence in portfolio.
      }
    }
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}
  finally{client.release();}
}
app.post("/api/gateway/connect",requireAuth,async(req,res)=>{
  if(!pool) return res.status(503).json({error:"Persistent database is required for the execution gateway."});
  const accountId=String(req.body?.accountId||"");
  try{
    const owned=await fetchOwnedAccount(req.session.derivToken,accountId);
    if(owned.type==="real"){const permission=await pool.query("SELECT real_money_enabled FROM execution_settings WHERE session_id=$1 AND account_id=$2",[req.sessionID,accountId]);if(!permission.rows[0]?.real_money_enabled)return res.status(423).json({error:"Real-money permission is OFF. Enable and save the explicit real-money switch before connecting this account."});}
    const prior=gateways.get(req.sessionID);
    if(prior?.ws?.readyState===WebSocket.OPEN && prior.accountId===accountId && prior.reconciled){
      const bal=await gatewayRequest(prior,{balance:1});
      return res.json({connected:true,accountType:prior.accountType,balance:bal.balance?.balance,openContracts:prior.openContracts||[]});
    }
    if(prior?.ws) prior.ws.close();
    const otpResponse=await fetch("https://api.derivws.com/trading/v1/options/accounts/"+encodeURIComponent(accountId)+"/otp",{method:"POST",headers:{Authorization:"Bearer "+req.session.derivToken}});
    const otpJson=await otpResponse.json();
    if(!otpResponse.ok||!otpJson.data?.url||!otpJson.data.url.includes("/ws/"+owned.type)) throw new Error(otpJson.errors?.[0]?.message||"Could not create the selected account gateway session.");
    const ws=new WebSocket(otpJson.data.url);
    const gateway={sessionId:req.sessionID,accountId,accountType:owned.type,currency:owned.account.currency||"USD",ws,pending:new Map(),connected:false,reconciled:false,autoEnabled:false,openContracts:[],lastSettlements:[]};
    gateways.set(req.sessionID,gateway);attachGatewayEvents(gateway);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("Deriv gateway connection timed out.")),12000);
      ws.once("open",()=>{clearTimeout(timer);resolve();});
      ws.once("error",e=>{clearTimeout(timer);reject(e);});
    });
    gateway.connected=true;
    const portfolio=await gatewayRequest(gateway,{portfolio:1});
    await reconcileGatewayPortfolio(gateway,portfolio.portfolio?.contracts||[]);
    const balance=await gatewayRequest(gateway,{balance:1});
    res.json({connected:true,accountType:owned.type,balance:balance.balance?.balance,currency:balance.balance?.currency,openContracts:gateway.openContracts});
  }catch(e){gateways.delete(req.sessionID);res.status(502).json({error:e.message||"Could not establish secure server gateway."});}
});
app.post("/api/gateway/auto",requireAuth,async(req,res)=>{
  const gateway=gateways.get(req.sessionID);
  const accountId=String(req.body?.accountId||"");
  const enabled=req.body?.enabled===true;
  if(!gateway?.connected||!gateway.reconciled||gateway.accountId!==accountId) return res.status(409).json({error:"Reconciled server gateway is required."});
  if(enabled){const permission=await pool.query("SELECT real_money_enabled FROM execution_settings WHERE session_id=$1 AND account_id=$2",[req.sessionID,accountId]);if(gateway.accountType==="real"&&!permission.rows[0]?.real_money_enabled)return res.status(423).json({error:"Real-money permission is OFF. Enable and save it before arming execution."});gateway.autoEnabled=true;return res.json({enabled:true,accountType:gateway.accountType});}
  gateway.autoEnabled=false;
  res.json({enabled:false,locked:false});
});
app.post("/api/gateway/execute",requireAuth,async(req,res)=>{
  if(!pool) return res.status(503).json({error:"Persistent database unavailable."});
  const gateway=gateways.get(req.sessionID);
  if(!gateway?.connected||!gateway.reconciled||gateway.accountId!==String(req.body?.accountId||"")) return res.status(409).json({error:"Server gateway is not connected and reconciled. Reconnect the demo account."});
  const clientOrderId=String(req.body?.clientOrderId||"");
  const symbol=String(req.body?.symbol||"");
  const direction=String(req.body?.direction||"").toUpperCase();
  const duration=Number(req.body?.duration);
  const durationUnit=String(req.body?.durationUnit||"t");
  if(!/^[A-Za-z0-9_-]{12,80}$/.test(clientOrderId)||!symbol||!["CALL","PUT"].includes(direction)||!Number.isInteger(duration)||duration<1||duration>60||!["t","s","m"].includes(durationUnit)) return res.status(400).json({error:"Invalid order intent."});
  const client=await pool.connect();let reservationId=null;let buyAttempted=false;
  try{
    await client.query("BEGIN");
    await client.query("INSERT INTO risk_daily(session_id,account_id,trade_date) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[req.sessionID,gateway.accountId,utcDate()]);
    const cfg=await client.query("SELECT fixed_stake,max_open_trades,real_money_enabled,daily_loss_limit,max_trades_per_period,trade_period_minutes FROM execution_settings WHERE session_id=$1 AND account_id=$2 FOR UPDATE",[req.sessionID,gateway.accountId]);
    const setting=cfg.rows[0]||{fixed_stake:1,max_open_trades:1,real_money_enabled:false,daily_loss_limit:10,max_trades_per_period:20,trade_period_minutes:1440};
    if(gateway.accountType==="real"&&!setting.real_money_enabled) throw new Error("Real-money permission is OFF. New order blocked.");
    if(!gateway.autoEnabled) throw new Error("Server auto-execution is OFF. Enable it from the execution console first.");
    const stake=Number(setting.fixed_stake);
    const daily=await client.query("SELECT realized_pnl,trade_count,open_count FROM risk_daily WHERE session_id=$1 AND account_id=$2 AND trade_date=$3 FOR UPDATE",[req.sessionID,gateway.accountId,utcDate()]);
    const d=daily.rows[0];
    if(Number(d.realized_pnl)<=-Number(setting.daily_loss_limit)) throw new Error("Configured daily loss limit reached.");
    const periodCount=await client.query("SELECT COUNT(*)::int AS n FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND created_at>=NOW()-($3::text||' minutes')::interval AND status<>'released'",[req.sessionID,gateway.accountId,Number(setting.trade_period_minutes)]);
    if(Number(periodCount.rows[0]?.n||0)>=Number(setting.max_trades_per_period)) throw new Error("Configured maximum trades per period reached.");
    if(Number(d.open_count)>=Number(setting.max_open_trades)) throw new Error("Maximum simultaneous trades reached.");
    const existing=await client.query("SELECT id,contract_id,status FROM risk_reservations WHERE session_id=$1 AND client_order_id=$2",[req.sessionID,clientOrderId]);
    if(existing.rowCount) throw new Error("Duplicate order request blocked.");
    reservationId=crypto.randomUUID();
    await client.query("INSERT INTO risk_reservations(id,session_id,account_id,trade_date,symbol,direction,stake,status,client_order_id) VALUES($1,$2,$3,$4,$5,$6,$7,'reserved',$8)",[reservationId,req.sessionID,gateway.accountId,utcDate(),symbol,direction,stake,clientOrderId]);
    await client.query("UPDATE risk_daily SET trade_count=trade_count+1,open_count=open_count+1 WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",[req.sessionID,gateway.accountId,utcDate()]);
    await client.query("COMMIT");
    const proposal=await gatewayRequest(gateway,{proposal:1,amount:stake,basis:"stake",contract_type:direction,currency:String(gateway.currency||"USD"),duration,duration_unit:durationUnit,underlying_symbol:symbol});
    const p=proposal.proposal;
    if(!p?.id||!(Number(p.ask_price)>0)||!(Number(p.payout)>Number(p.ask_price))) throw new Error("Deriv did not return a valid stake and payout proposal.");
    if(gateway.accountType==="demo"){
      const probability=Number(req.body?.minimumWinProbability);
      if(!Number.isFinite(probability)||probability<0.40||probability>0.99) throw new Error("Demo signal has no valid walk-forward confidence estimate.");
      const conservativeExpectedValue=probability*Number(p.payout)-Number(p.ask_price);
      if(!(conservativeExpectedValue>0)) throw new Error("Live Deriv payout does not cover the signal confidence estimate. Trade skipped.");
    }
    if(!gateway.autoEnabled) throw new Error("Emergency stop received before purchase. Order cancelled.");
    buyAttempted=true;
    const buy=await gatewayRequest(gateway,{buy:p.id,price:Number(p.ask_price)});
    const contractId=String(buy.buy?.contract_id||"");
    if(!contractId) throw new Error("Deriv buy response did not contain a contract ID.");
    await pool.query("UPDATE risk_reservations SET contract_id=$3,status='open' WHERE id=$1 AND session_id=$2 AND status='reserved'",[reservationId,req.sessionID,contractId]);
    gateway.openContracts.push({contractId,symbol,buyPrice:Number(buy.buy.buy_price||p.ask_price)});
    gatewayRequest(gateway,{proposal_open_contract:1,contract_id:Number(contractId),subscribe:1}).catch(()=>{});
    res.json({accepted:true,contractId,stake:Number(buy.buy.buy_price||stake),payout:Number(buy.buy.payout||p.payout||0),direction,symbol});
  }catch(e){
    if(reservationId && !buyAttempted){
      const c=await pool.connect();
      try{await c.query("BEGIN");const q=await c.query("UPDATE risk_reservations SET status='released' WHERE id=$1 AND session_id=$2 AND status='reserved' RETURNING account_id,trade_date",[reservationId,req.sessionID]);if(q.rowCount)await c.query("UPDATE risk_daily SET open_count=GREATEST(0,open_count-1),trade_count=GREATEST(0,trade_count-1) WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",[req.sessionID,q.rows[0].account_id,q.rows[0].trade_date]);await c.query("COMMIT");}catch{await c.query("ROLLBACK").catch(()=>{});}finally{c.release();}
    }
    res.status(409).json({error:e.message||"Order rejected by server gateway."});
  }finally{client.release();}
});
app.get("/api/gateway/status",requireAuth,async(req,res)=>{
  if(!pool)return res.status(503).json({error:"Persistent database unavailable."});
  const gateway=gateways.get(req.sessionID);
  try{
    const accountId=String(req.query.accountId||"");
    const q=await pool.query("SELECT realized_pnl,trade_count,open_count FROM risk_daily WHERE session_id=$1 AND account_id=$2 AND trade_date=$3",[req.sessionID,accountId,utcDate()]);
    const row=q.rows[0]||{realized_pnl:0,trade_count:0,open_count:0};
    const cfg=await pool.query("SELECT daily_loss_limit,max_trades_per_period,trade_period_minutes,max_open_trades FROM execution_settings WHERE session_id=$1 AND account_id=$2",[req.sessionID,accountId]);
    const setting=cfg.rows[0]||{daily_loss_limit:10,max_trades_per_period:20,trade_period_minutes:1440,max_open_trades:1};
    const period=await pool.query("SELECT COUNT(*)::int AS n FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND created_at>=NOW()-($3::text||' minutes')::interval AND status<>'released'",[req.sessionID,accountId,Number(setting.trade_period_minutes)]);
    const contracts=await pool.query("SELECT contract_id,symbol,direction,stake,status FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND status IN ('reserved','open') ORDER BY created_at DESC",[req.sessionID,accountId]);
    const recentSettlements=await pool.query("SELECT contract_id,pnl,status,settled_at FROM risk_reservations WHERE session_id=$1 AND account_id=$2 AND status='settled' ORDER BY settled_at DESC LIMIT 30",[req.sessionID,accountId]);
    res.json({connected:Boolean(gateway?.connected&&gateway.reconciled&&gateway.accountId===accountId),openCount:Number(row.open_count),tradeCount:Number(row.trade_count),realizedPnl:Number(row.realized_pnl),dailyLossLimit:Number(setting.daily_loss_limit),maxTradesPerPeriod:Number(setting.max_trades_per_period),tradePeriodMinutes:Number(setting.trade_period_minutes),periodTradeCount:Number(period.rows[0]?.n||0),maxOpenTrades:Number(setting.max_open_trades),contracts:contracts.rows,recentSettlements:recentSettlements.rows});
  }catch{res.status(500).json({error:"Could not load gateway status."});}
});

app.post("/api/accounts/:accountId/otp",requireAuth,(_req,res)=>res.status(410).json({error:"Authenticated trading URLs are server-only. Use the server execution gateway."}));

app.post("/auth/logout", (req, res) => {const gateway=gateways.get(req.sessionID);if(gateway?.ws)gateway.ws.close();gateways.delete(req.sessionID);req.session.destroy(() => res.json({ ok: true }));});
app.get("*", (_req, res) => res.sendFile(process.cwd() + "/public/index.html"));
if (pool) {
  ensureRiskSchema().then(() => {
    app.listen(PORT, () => console.log(`Deriv Hybrid running on port ${PORT}; persistent sessions and risk ledger: enabled`));
  }).catch(err => {
    console.error("Database schema initialisation failed:", err.message);
    process.exit(1);
  });
} else {
  app.listen(PORT, () => console.log(`Deriv Hybrid running on port ${PORT}; persistent sessions: false`));
}

process.on("SIGTERM", async () => {
  if (pool) await pool.end().catch(() => {});
  process.exit(0);
});
