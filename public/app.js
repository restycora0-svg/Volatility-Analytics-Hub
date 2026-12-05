const $ = id => document.getElementById(id);
const state = {ws:null,account:null,accountType:null,gatewayConnected:false,symbols:[],symbol:null,ticks:[],candles:[],auto:false,stopped:true,signal:null,proposalBusy:false,lastTradeAt:0,openContracts:0,journal:[],dayPnl:0,pendingDirection:null,pendingStake:0,paperCapture:false,paperPending:false,paperPositions:[],researchPositions:[],researchEvalBusy:false,researchLastSignal:{},researchPending:null,quoteSamples:[],lastQuoteAt:0,quoteQueue:[],pendingQuote:null,liveTickCounter:0,lastSignalKey:null,liveSignalValidityTicks:1,dailyLossLimit:10,maxTradesPerPeriod:20,tradePeriodMinutes:1440,backtestTicks:[],backtestTimer:null,backtestPending:false,backtestRequestedCount:0,backtestStartEpoch:0,backtestEndEpoch:"latest",pendingRiskReservationId:null,reservationsByContract:{},fixedStake:1,maxOpenTrades:1};
const VOL_RE=/^(R_(10|25|50|75|100)|1HZ(10|25|50|75|100)V)$/;
function send(x){if(!state.ws||state.ws.readyState!==WebSocket.OPEN)throw Error("Trading connection is not open.");state.ws.send(JSON.stringify(x));}
const ACTIVITY_KEY="vah-activity-v1";let activityEntries=[];
function escapeHtml(v){return String(v).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function renderActivity(){const h=$("activityEntries");if(h)h.innerHTML=activityEntries.slice(0,100).map(x=>"<div class='activity-row'><time>"+x.time+"</time><b class='level "+x.level.toLowerCase()+"'>"+x.level+"</b><span>"+escapeHtml(x.message)+"</span></div>").join("")||"<div class='muted'>No activity recorded yet.</div>";}
function logActivity(level,message){activityEntries.unshift({time:new Date().toLocaleString(),level,message:String(message)});activityEntries=activityEntries.slice(0,200);try{localStorage.setItem(ACTIVITY_KEY,JSON.stringify(activityEntries));}catch{}renderActivity();}
function loadActivity(){try{const a=JSON.parse(localStorage.getItem(ACTIVITY_KEY)||"[]");if(Array.isArray(a))activityEntries=a.slice(0,200);}catch{activityEntries=[];}renderActivity();}
$("clearActivity").onclick=()=>{activityEntries=[];try{localStorage.removeItem(ACTIVITY_KEY);}catch{}renderActivity();logActivity("INFO","Activity log cleared. Trade journals and research data were not changed.");};
const DB_NAME="vah-research-v1";
let researchDB;
function openResearchDB(){return new Promise((resolve,reject)=>{const q=indexedDB.open(DB_NAME,3);q.onupgradeneeded=()=>{const db=q.result;if(!db.objectStoreNames.contains("quotes"))db.createObjectStore("quotes",{keyPath:"id",autoIncrement:true});if(!db.objectStoreNames.contains("paper"))db.createObjectStore("paper",{keyPath:"id",autoIncrement:true});if(!db.objectStoreNames.contains("models"))db.createObjectStore("models",{keyPath:"id"});if(!db.objectStoreNames.contains("runs"))db.createObjectStore("runs",{keyPath:"runId"});};q.onsuccess=()=>{researchDB=q.result;resolve(researchDB);};q.onerror=()=>reject(q.error);});}
function dbAdd(store,value){return new Promise((resolve,reject)=>{const tx=researchDB.transaction(store,"readwrite"),q=tx.objectStore(store).add(value);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});}
function dbAll(store){return new Promise((resolve,reject)=>{const q=researchDB.transaction(store).objectStore(store).getAll();q.onsuccess=()=>resolve(q.result||[]);q.onerror=()=>reject(q.error);});}
function dbPut(store,value){return new Promise((resolve,reject)=>{const tx=researchDB.transaction(store,"readwrite"),q=tx.objectStore(store).put(value);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});}
async function refreshResearchCounts(){if(!researchDB)return;state.quoteSamples=await dbAll("quotes");const p=await dbAll("paper");$("quoteCount").textContent=state.quoteSamples.length;$("paperCount").textContent=p.length;$("paperJournal").innerHTML=p.slice(-20).reverse().map(x=>"<div class='trade'>"+x.symbol+" · "+x.direction+" · "+x.status+" · "+x.net.toFixed(2)+" "+x.currency+"</div>").join("")||"No paper trades recorded.";}
function fmt(n){return Number.isFinite(Number(n))?Number(n).toFixed(2):"—";}
function showError(e){const message=e?.message||String(e);$("marketStatus").textContent=message;const bt=$("btStatus");if(bt&&/histor|backtest|tick|quote/i.test(message))bt.textContent=message;}
async function api(path,opts={}){const r=await fetch(path,{...opts,headers:{"Content-Type":"application/json",...(opts.headers||{})}});const j=await r.json();if(!r.ok)throw Error(j.error||"Request failed");return j;}
async function init(){loadActivity();logActivity("INFO","Application opened. Checking local research storage and Deriv authorisation.");try{await openResearchDB();await refreshResearchCounts();logActivity("SUCCESS","Local research database opened. Quote and paper-trade records loaded.");}catch(e){$("btStatus").textContent="Local research storage unavailable: "+e.message;logActivity("ERROR","Local research storage failed: "+e.message);}const c=await api("/api/config");$("authHint").textContent=c.configured?"OAuth configured · callback "+c.redirectUri:"OAuth environment configuration required.";const s=await api("/api/session");if(s.connected){$("connection").textContent="Authorised · choose an account";$("connect").textContent="Reconnect Deriv";logActivity("SUCCESS","Deriv OAuth session found. Loading eligible accounts.");await loadAccounts();}else logActivity("INFO","No active Deriv OAuth session. Connect an account to load market history.");if(new URLSearchParams(location.search).has("connected"))history.replaceState({},"","/");}
$("connect").onclick=()=>location.href="/auth/login";
$("refresh").onclick=()=>{if(state.ws&&state.ws.readyState===WebSocket.OPEN){send({active_symbols:"brief",req_id:1});if(state.symbol)selectSymbol(state.symbol);$("marketStatus").textContent="Refreshing Volatility Indices and live market data…";}else loadAccounts().catch(showError);};
$("useAccount").onclick=()=>connectSelectedAccount().catch(showError);
$("saveExecutionSettings").onclick=()=>saveExecutionSettings().catch(showError);
$("realMoneyToggle").onchange=async()=>{if($("realMoneyToggle").checked){const ok=prompt("Real-money permission only. Type ENABLE REAL MONEY to confirm. This will NOT enable live orders until the secure server gateway is deployed.");if(ok!=="ENABLE REAL MONEY"){$("realMoneyToggle").checked=false;return;}}try{await saveExecutionSettings();}catch(e){$("realMoneyToggle").checked=false;showError(e);}};
async function loadAccounts(){const j=await api("/api/accounts"),a=j.accounts||[],sel=$("accountSelect");sel.innerHTML="";if(!a.length)throw Error("No eligible Options accounts were returned.");a.forEach(x=>{const o=document.createElement("option");o.value=x.accountId;o.textContent=x.accountType.toUpperCase()+" · "+x.accountId+" · "+(x.currency||"—")+" · "+fmt(x.balance);sel.append(o);});sel.disabled=false;$("useAccount").disabled=false;$("connection").textContent="Authorised · "+a.length+" account(s) available";}
async function loadExecutionSettings(){const j=await api("/api/execution-settings/"+encodeURIComponent(state.account.accountId));state.fixedStake=j.fixedStake;state.maxOpenTrades=j.maxOpenTrades;state.dailyLossLimit=j.dailyLossLimit;state.maxTradesPerPeriod=j.maxTradesPerPeriod;state.tradePeriodMinutes=j.tradePeriodMinutes;$("stake").value=String(j.fixedStake);$("btStake").value=String(j.fixedStake);$("maxConcurrent").value=String(j.maxOpenTrades);$("maxConcurrentLabel").textContent=String(j.maxOpenTrades);$("dailyLossLimit").value=String(j.dailyLossLimit);$("maxTradesPerPeriod").value=String(j.maxTradesPerPeriod);$("tradePeriodMinutes").value=String(j.tradePeriodMinutes);$("lossStop").textContent=String(j.dailyLossLimit)+" account units";$("periodCount").textContent="0 / "+j.maxTradesPerPeriod;$("realMoneyToggle").checked=Boolean(j.realMoneyEnabled);$("realMoneyToggle").disabled=state.accountType!=="real";}
async function saveExecutionSettings(){if(!state.account)throw Error("Connect an account first.");const fixedStake=Number($("stake").value),maxOpenTrades=Number($("maxConcurrent").value),dailyLossLimit=Number($("dailyLossLimit").value),maxTradesPerPeriod=Number($("maxTradesPerPeriod").value),tradePeriodMinutes=Number($("tradePeriodMinutes").value);const j=await api("/api/execution-settings/"+encodeURIComponent(state.account.accountId),{method:"POST",body:JSON.stringify({fixedStake,maxOpenTrades,dailyLossLimit,maxTradesPerPeriod,tradePeriodMinutes,realMoneyEnabled:$("realMoneyToggle").checked})});Object.assign(state,{fixedStake:j.fixedStake,maxOpenTrades:j.maxOpenTrades,dailyLossLimit:j.dailyLossLimit,maxTradesPerPeriod:j.maxTradesPerPeriod,tradePeriodMinutes:j.tradePeriodMinutes});$("maxConcurrentLabel").textContent=String(j.maxOpenTrades);$("stake").value=String(j.fixedStake);$("lossStop").textContent=String(j.dailyLossLimit)+" account units";$("periodCount").textContent="0 / "+j.maxTradesPerPeriod;logActivity("SUCCESS","Execution risk settings saved: fixed stake "+j.fixedStake+", daily loss limit "+j.dailyLossLimit+", max "+j.maxTradesPerPeriod+" trades per "+j.tradePeriodMinutes+" minutes, max concurrent "+j.maxOpenTrades+".");$("marketStatus").textContent="Execution risk settings saved successfully.";}
async function connectSelectedAccount(){
 logActivity("INFO","Verifying selected Deriv account and loading execution settings.");
 const j=await api("/api/accounts"),a=(j.accounts||[]).find(x=>x.accountId===$("accountSelect").value);
 if(!a)throw Error("Selected account could not be verified.");
 state.account=a;state.accountType=a.accountType;await loadExecutionSettings();
 if(a.accountType==="real"&&!$("realMoneyToggle").checked)throw Error("Real-money permission is OFF. Enable the real-money switch and save settings before connecting.");
 logActivity("INFO","Connecting "+a.accountType+" account to the server-side Deriv execution gateway and reconciling open contracts.");
 const gateway=await api("/api/gateway/connect",{method:"POST",body:JSON.stringify({accountId:a.accountId})});
 logActivity("SUCCESS",a.accountType.toUpperCase()+" execution gateway connected; open contracts reconciled.");
 state.gatewayConnected=Boolean(gateway.connected);state.openContracts=(gateway.openContracts||[]).length;state.auto=false;state.stopped=true;state.candles=[];state.ticks=[];
 $("execAccount").textContent=a.accountId;$("execMode").textContent=a.accountType.toUpperCase();$("modeBadge").textContent=a.accountType.toUpperCase()+" ACCOUNT";
 $("balance").textContent=fmt(gateway.balance??a.balance)+" "+(gateway.currency||a.currency||"");$("open").textContent=String(state.openContracts);
 const market=new WebSocket("wss://api.derivws.com/trading/v1/options/ws/public");state.ws=market;
 market.onopen=()=>{logActivity("SUCCESS","Public Deriv market-data WebSocket connected.");$("connection").textContent=a.accountType.toUpperCase()+" execution gateway + public market data online";$("dot").style.background="#42d6a0";$("wsHealth").textContent="Online";$("auto").disabled=false;$("auto").textContent="Start automatic trading";$("stop").disabled=false;send({active_symbols:"brief",req_id:1});};
 market.onmessage=e=>onMessage(JSON.parse(e.data));
 market.onerror=()=>{logActivity("ERROR","Public market-data WebSocket error.");showError(Error("Public market-data connection error."));};
 market.onclose=()=>{logActivity("WARNING","Market-data WebSocket disconnected; automatic execution disabled.");$("connection").textContent="Market data disconnected";$("wsHealth").textContent="Offline";state.auto=false;state.stopped=true;if(state.account)api("/api/gateway/auto",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,enabled:false})}).catch(()=>{});updateAuto();};
 await syncGatewayStatus();
}
function requestBacktestPage(end){const remaining=Math.max(1,state.backtestRequestedCount-state.backtestTicks.length);const count=Math.min(2000,remaining);state.backtestEndEpoch=end;send({ticks_history:$("btSymbol").value||state.symbol,count,start:state.backtestStartEpoch,end,style:"ticks",adjust_start_time:1,req_id:40});}
function armBacktestTimeout(){clearTimeout(state.backtestTimer);state.backtestTimer=setTimeout(()=>{state.backtestPending=false;state.backtestTimer=null;const button=$("runBacktest");button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent="Timed out while requesting a historical tick page. Check the connection and try again.";logActivity("ERROR","Backtest timed out waiting for a historical tick page.");},30000);}
function onMessage(m){if(m.req_id===40){if(m.error){clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;const button=$("runBacktest");button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent="Historical data request failed: "+(m.error.message||"Unknown Deriv error");logActivity("ERROR","Backtest history request rejected: "+(m.error.message||"Unknown Deriv error"));return;}if(!m.history?.prices||!m.history?.times){clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;const button=$("runBacktest");button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent="Deriv returned no historical tick series for "+marketName($("btSymbol").value||state.symbol)+".";logActivity("ERROR","Deriv returned an empty historical tick page.");return;}
const page=(m.history.prices||[]).map((price,i)=>({q:+price,t:+m.history.times[i]})).filter(x=>Number.isFinite(x.q)&&Number.isFinite(x.t));const merged=new Map(state.backtestTicks.map(x=>[x.t+":"+x.q,x]));for(const x of page)merged.set(x.t+":"+x.q,x);state.backtestTicks=[...merged.values()].sort((x,y)=>x.t-y.t);const minuteCount=new Set(state.backtestTicks.map(x=>Math.floor(x.t/60))).size;const oldest=state.backtestTicks.length?state.backtestTicks[0].t:0;logActivity("INFO","Backtest page returned "+page.length+" ticks; accumulated "+state.backtestTicks.length+" unique ticks across "+minuteCount+" one-minute candles.");
if(minuteCount>=81&&(state.backtestTicks.length>=state.backtestRequestedCount||oldest<=state.backtestStartEpoch)){clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;const button=$("runBacktest");$("btStatus").textContent="Collected "+state.backtestTicks.length.toLocaleString()+" ticks across "+minuteCount+" candles. Running replay…";runTickReplay().catch(e=>{$("btStatus").textContent="Backtest failed: "+(e.message||e);logActivity("ERROR","Backtest processing failed: "+(e.message||e));}).finally(()=>{button.disabled=false;button.textContent="Train & validate";});return;}
if(state.backtestTicks.length>=state.backtestRequestedCount&&state.backtestRequestedCount<50000){const next=Math.min(50000,Math.max(state.backtestRequestedCount+1000,state.backtestRequestedCount*2));state.backtestRequestedCount=next;logActivity("WARNING","Collected "+state.backtestTicks.length+" ticks but only "+minuteCount+" candles. Expanding total history target to "+next+".");}
if(state.backtestTicks.length<state.backtestRequestedCount&&oldest>state.backtestStartEpoch){const nextEnd=Math.max(state.backtestStartEpoch,oldest-1);state.backtestPending=true;$("btStatus").textContent="Collected "+state.backtestTicks.length.toLocaleString()+" ticks across "+minuteCount+" candles. Fetching the next older page…";armBacktestTimeout();try{requestBacktestPage(nextEnd);}catch(e){clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;const button=$("runBacktest");button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent="Could not request the next history page: "+e.message;logActivity("ERROR","Historical pagination failed: "+e.message);}return;}
clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;const button=$("runBacktest");button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent="Insufficient history: Deriv supplied "+state.backtestTicks.length+" ticks across "+minuteCount+" one-minute candles after paginating to "+new Date(state.backtestStartEpoch*1000).toISOString()+". At least 81 candles are required.";logActivity("ERROR","Insufficient history after paginating: "+state.backtestTicks.length+" ticks across "+minuteCount+" candles. History start: "+new Date(state.backtestStartEpoch*1000).toISOString()+".");return;}if(m.error){if(m.req_id===31){state.paperPending=false;state.pendingQuote=null;if(!state.quoteQueue.length)state.lastQuoteAt=Date.now();setTimeout(pumpPaperQuoteQueue,300);}if(m.req_id===32){state.researchPending=null;logActivity("WARNING","Deriv rejected a model-linked paper quote; signal was not counted as a trade.");}if(m.req_id===20)state.proposalBusy=false;if(m.req_id===21&&state.pendingRiskReservationId){api("/api/risk/"+state.pendingRiskReservationId+"/release",{method:"POST",body:"{}"}).catch(()=>{});state.pendingRiskReservationId=null;}showError(Error(m.error.message||"Deriv API error"));return;}if(m.msg_type==="active_symbols"){state.symbols=(m.active_symbols||[]).filter(s=>VOL_RE.test(s.underlying_symbol||s.symbol));renderMarkets();if(!state.symbol&&state.symbols.length)selectSymbol(state.symbols[0].underlying_symbol||state.symbols[0].symbol);}if(m.msg_type==="history"&&m.history?.candles){logActivity("SUCCESS","Analysis loaded "+m.history.candles.length+" one-minute candles for "+marketName(state.symbol)+".");state.candles=m.history.candles.map(c=>({epoch:+c.epoch,open:+c.open,high:+c.high,low:+c.low,close:+c.close})).filter(c=>[c.epoch,c.open,c.high,c.low,c.close].every(Number.isFinite)).slice(-500);evaluate();$("marketStatus").textContent="Loaded "+state.candles.length+" historical candles.";}if(m.msg_type==="contracts_for")$("marketStatus").textContent=state.symbol+" · contract types: "+((m.contracts_for?.available||[]).map(c=>c.contract_type).join(", ")||"none returned");if(m.msg_type==="tick"&&m.tick){const q=+m.tick.quote,t=+m.tick.epoch;if(Number.isFinite(q)){state.ticks.push({q,t});state.liveTickCounter++;settlePaperPositions(q,t);settleSignalPaperPositions(q,t);if(state.ticks.length>600)state.ticks.shift();$("quote").textContent=fmt(q);buildCandle({q,t});evaluate();evaluateLiveResearchSignal().catch(e=>logActivity("ERROR","Live research signal evaluation failed: "+(e.message||e)));}}if(m.msg_type==="proposal"&&m.req_id===31&&state.paperPending){recordPaperQuote(m.proposal||{}).catch(showError);return;}if(m.msg_type==="proposal"&&m.req_id===32&&state.researchPending){recordSignalPaperQuote(m.proposal||{}).catch(showError);return;}if(m.msg_type==="proposal_open_contract"&&m.proposal_open_contract){const p=m.proposal_open_contract;if(p.is_sold||p.status==="sold"||p.is_expired){state.openContracts=Math.max(0,state.openContracts-1);$("open").textContent=state.openContracts;const profit=+(p.profit||0);state.dayPnl+=profit;$("pnl").textContent=fmt(state.dayPnl);const row=state.journal.find(x=>String(x.id)===String(p.contract_id));if(row){row.status=profit>=0?"WON":"LOST";row.profit=profit;}const reservationId=state.reservationsByContract[String(p.contract_id)];if(reservationId){delete state.reservationsByContract[String(p.contract_id)];api("/api/risk/"+reservationId+"/settle",{method:"POST",body:JSON.stringify({pnl:profit})}).then(()=>api("/api/risk/"+encodeURIComponent(state.account.accountId))).then(r=>{state.dayPnl=r.realizedPnl; $("pnl").textContent=fmt(state.dayPnl);if(state.dayPnl<=-state.dailyLossLimit)emergencyStop("Configured daily loss limit reached.");}).catch(showError);}renderJournal();if(state.dayPnl<=-state.dailyLossLimit)emergencyStop("Configured daily loss limit reached.");}}}
async function syncGatewayStatus(){if(!state.account||!["demo","real"].includes(state.accountType))return;const s=await api("/api/gateway/status?accountId="+encodeURIComponent(state.account.accountId));state.gatewayConnected=s.connected;state.openContracts=s.openCount;$("open").textContent=String(s.openCount);state.dayPnl=s.realizedPnl;state.dailyLossLimit=s.dailyLossLimit??state.dailyLossLimit;state.maxTradesPerPeriod=s.maxTradesPerPeriod??state.maxTradesPerPeriod;state.tradePeriodMinutes=s.tradePeriodMinutes??state.tradePeriodMinutes;$("pnl").textContent=fmt(s.realizedPnl);$("lossStop").textContent=String(state.dailyLossLimit)+" account units";$("periodCount").textContent=(s.periodTradeCount??0)+" / "+state.maxTradesPerPeriod;for(const row of s.recentSettlements||[]){const entry=state.journal.find(x=>String(x.id)===String(row.contract_id));if(entry){entry.status=Number(row.pnl)>=0?"WON":"LOST";entry.profit=Number(row.pnl);}}renderJournal();if(s.realizedPnl<=-state.dailyLossLimit)emergencyStop("Configured daily loss limit reached.");}
setInterval(()=>{if(state.account&&["demo","real"].includes(state.accountType))syncGatewayStatus().catch(()=>{});},5000);
function marketName(sym){const key=String(sym||"");const fast=key.startsWith("1HZ");const match=key.match(/(?:^R_|^1HZ)?(10|25|50|75|100)V?$/);if(!match)return key;const n=match[1];return "Volatility "+n+(fast?" (1s)":"")+" Index";}
function renderMarkets(){const host=$("markets");host.innerHTML="";const select=$("btSymbol"),prior=select.value;select.innerHTML="";state.symbols.forEach(s=>{const sym=s.underlying_symbol||s.symbol,label=marketName(sym),b=document.createElement("button");b.className="chip"+(state.symbol===sym?" active":"");b.textContent=label;b.title=sym;b.onclick=()=>selectSymbol(sym);host.append(b);const o=document.createElement("option");o.value=sym;o.textContent=label;select.append(o);});if(prior&&state.symbols.some(s=>(s.underlying_symbol||s.symbol)===prior))select.value=prior;else if(state.symbol)select.value=state.symbol;if(!state.symbols.length)host.textContent="No matching Volatility Indices returned.";}
function selectSymbol(sym){logActivity("INFO","Selected "+marketName(sym)+". Requesting historical candles, live ticks and contract metadata.");state.quoteQueue=[];state.pendingQuote=null;state.paperPending=false;state.symbol=sym;state.ticks=[];state.candles=[];$("selectedSymbol").textContent=marketName(sym);$("marketStatus").textContent="Loading historical and live data…";renderMarkets();send({ticks_history:sym,count:500,end:"latest",style:"candles",granularity:60,req_id:4});send({ticks:sym,subscribe:1,req_id:5});send({contracts_for:sym,req_id:6});}
function buildCandle(t){const minute=Math.floor(t.t/60)*60,last=state.candles.at(-1);if(!last||last.epoch!==minute)state.candles.push({epoch:minute,open:t.q,high:t.q,low:t.q,close:t.q});else{last.high=Math.max(last.high,t.q);last.low=Math.min(last.low,t.q);last.close=t.q;}if(state.candles.length>500)state.candles.shift();}
function ema(v,p){if(v.length<p)return null;const k=2/(p+1);let n=v.slice(0,p).reduce((a,b)=>a+b,0)/p;for(const x of v.slice(p))n=x*k+n*(1-k);return n;}
function setupAt(data,i){const closes=data.slice(i-79,i+1).map(x=>x.close),fast=ema(closes,9),slow=ema(closes,21),recent=data.slice(i-19,i+1),prior=data.slice(i-39,i-19),hi=Math.max(...prior.map(x=>x.high)),lo=Math.min(...prior.map(x=>x.low)),cur=recent.at(-1),prev=recent.at(-2);if(fast>slow&&cur.low<lo&&cur.close>lo&&cur.close>prev.high&&cur.close>cur.open)return "CALL";if(fast<slow&&cur.high>hi&&cur.close<hi&&cur.close<prev.low&&cur.close<cur.open)return "PUT";return null;}
function evaluate(){const d=state.candles;if(d.length<80){$("marketStatus").textContent="Collecting candles: "+d.length+"/80";return;}const closes=d.map(x=>x.close),fast=ema(closes.slice(-80),9),slow=ema(closes.slice(-80),21),prior=d.slice(-40,-20),cur=d.at(-1),prev=d.at(-2),hi=Math.max(...prior.map(x=>x.high)),lo=Math.min(...prior.map(x=>x.low)),up=cur.low<lo&&cur.close>lo,down=cur.high>hi&&cur.close<hi,bull=cur.close>prev.high&&cur.close>cur.open,bear=cur.close<prev.low&&cur.close<prev.open,dir=setupAt(d,d.length-1),signalKey=dir?dir+"|"+cur.epoch:null;$("trend").textContent=fast>slow?"Bullish":"Bearish";$("liquidity").textContent=up?"Low sweep":down?"High sweep":"No sweep";$("structure").textContent=bull?"Bullish break":bear?"Bearish break":"No displacement";$("statsCheck").textContent="80+ candles available";if(!dir){state.signal=null;state.lastSignalKey=null;}else if(signalKey!==state.lastSignalKey){state.lastSignalKey=signalKey;state.signal={direction:dir,createdTick:state.liveTickCounter,expiresTick:state.liveTickCounter+state.liveSignalValidityTicks,signalCandle:cur.epoch};$("signals").textContent=String(+$("signals").textContent+1);}else if(state.signal&&state.liveTickCounter>state.signal.expiresTick){state.signal=null;}const active=state.signal&&state.liveTickCounter<=state.signal.expiresTick;$("signal").textContent=active?"SETUP "+state.signal.direction+" · expires after "+Math.max(0,state.signal.expiresTick-state.liveTickCounter)+" more ticks · research validity default":dir?"SIGNAL EXPIRED · NO TRADE":"NO TRADE · conditions not aligned";$("signal").className="signal"+(active?" good":"");$("marketStatus").textContent=d.length+" candles · "+state.ticks.length+" live ticks";if(state.paperCapture&&Date.now()-state.lastQuoteAt>60000&&!state.paperPending&&!state.proposalBusy&&state.quoteQueue.length===0)startQuoteCycle();/* Candle setup is display-only. Auto-orders must come exclusively from the validated research model pipeline. */}
async function requestProposal(dir){if(state.proposalBusy||!state.gatewayConnected)return;const stake=+$("stake").value;if(!Number.isFinite(stake)||stake<0.35||stake>10||Math.abs(stake-state.fixedStake)>0.000001){showError(Error("Stake must equal your saved fixed stake (0.35–10 account units). Save settings before trading."));return;}state.pendingDirection=dir;state.pendingStake=stake;state.proposalBusy=true;const d=$("duration").value;const duration=+d.replace("m","");const durationUnit=d.endsWith("m")?"m":"t";try{const order=await api("/api/gateway/execute",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,clientOrderId:crypto.randomUUID(),symbol:state.symbol,direction:dir,duration,durationUnit,currency:state.account.currency||"USD"})});state.openContracts++;$("open").textContent=String(state.openContracts);state.journal.unshift({id:order.contractId,side:dir,stake:order.stake,status:"OPEN",time:new Date().toLocaleTimeString()});renderJournal();state.lastTradeAt=Date.now();await syncGatewayStatus();}catch(e){showError(e);if(/gateway|duplicate|risk|limit|reconciled/i.test(e.message))emergencyStop("ORDER BLOCKED · "+e.message);}finally{state.proposalBusy=false;}}
function updateAuto(){$("autoStatus").textContent=state.auto?"ON":"OFF";$("auto").textContent=state.auto?"Pause automatic trading":"Start automatic trading";$("auto").className=state.auto?"danger":"";}
$("auto").onclick=async()=>{
 if(!state.ws||state.ws.readyState!==WebSocket.OPEN)return showError(Error("Market-data connection is offline. Reconnect your Deriv account."));
 if(!state.gatewayConnected)return showError(Error("Deriv execution gateway is not connected. Connect the selected demo account first."));
 if(state.auto){state.auto=false;state.stopped=true;await api("/api/gateway/auto",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,enabled:false})}).catch(showError);$("executionMode").textContent="STOPPED";updateAuto();return;}
 if(state.ticks.length<25)return showError(Error("Collecting live ticks: "+state.ticks.length+"/25. Keep the selected index open for a few seconds."));
 if(!state.symbol)return showError(Error("Select a Volatility Index."));
 if(state.accountType==="demo"){const models=await dbAll("models");const ready=models.some(m=>m.symbol===state.symbol&&m.entryDelay===0&&[5,10,15].includes(m.duration)&&Array.isArray(m.demoPatterns)&&m.demoPatterns.length>0);if(!ready)return showError(Error("No demo-ready strategy exists for this index yet. Open Learning and run Train & validate first. The app will then choose Rise or Fall automatically."));}
 if(state.accountType==="real"&&!$("realMoneyToggle").checked)return showError(Error("Real-money permission is OFF."));
 try{await api("/api/gateway/auto",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,enabled:true})});state.auto=true;state.stopped=false;$("executionMode").textContent=state.accountType.toUpperCase()+" AUTO";logActivity("WARNING",state.accountType.toUpperCase()+" automatic order execution armed by user. Eligible validated model signals will submit actual Deriv orders.");updateAuto();}
 catch(e){showError(e);}
};
$("stop").onclick=()=>emergencyStop("EMERGENCY STOP · new orders disabled.");
function emergencyStop(reason){logActivity("WARNING",reason);state.auto=false;state.stopped=true;state.proposalBusy=false;if(state.account&&state.gatewayConnected)api("/api/gateway/auto",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,enabled:false})}).catch(()=>{});$("executionMode").textContent="STOPPED";updateAuto();$("signal").textContent=reason;$("signal").className="signal bad";}
function renderJournal(){$("journal").innerHTML=state.journal.length?state.journal.slice(0,30).map(x=>"<div class='trade'><b>"+x.side+"</b> · "+x.status+" · "+x.time+(x.profit!==undefined?" · P/L "+fmt(x.profit):"")+"</div>").join(""):"No trades recorded.";}
document.querySelectorAll(".tab").forEach(b=>b.onclick=()=>{document.querySelectorAll(".tab").forEach(x=>x.classList.toggle("active",x===b));document.querySelectorAll(".tabPanel").forEach(x=>x.classList.toggle("hidden",x.id!=="tab-"+b.dataset.tab));});


function startQuoteCycle(){if(!state.account||!state.symbol||!state.ws||state.ws.readyState!==WebSocket.OPEN||state.paperPending)return;state.quoteQueue=[];for(const duration of [5,10,15])for(const direction of ["CALL","PUT"])state.quoteQueue.push({symbol:state.symbol,direction,duration,stake:+$("btStake").value||1});logActivity("INFO","Starting six-way timestamped quote capture: CALL and PUT at 5, 10 and 15 ticks.");pumpPaperQuoteQueue();}
function pumpPaperQuoteQueue(){if(!state.paperCapture||state.paperPending||!state.quoteQueue.length||!state.ws||state.ws.readyState!==WebSocket.OPEN)return;const item=state.quoteQueue.shift();state.pendingQuote={...item,requestedAt:Date.now(),spot:state.ticks.at(-1)?.q??null,epoch:state.ticks.at(-1)?.t??Math.floor(Date.now()/1000)};state.paperPending=true;send({proposal:1,amount:item.stake,basis:"stake",contract_type:item.direction,currency:state.account.currency||"USD",duration:item.duration,duration_unit:"t",underlying_symbol:item.symbol,req_id:31});}
async function recordPaperQuote(p){state.paperPending=false;const item=state.pendingQuote;state.pendingQuote=null;const ask=+p.ask_price,payout=+p.payout;if(!item||!(ask>0&&payout>ask)){logActivity("WARNING","Deriv quote omitted a valid stake/payout. Snapshot skipped.");if(!state.quoteQueue.length)state.lastQuoteAt=Date.now();setTimeout(pumpPaperQuoteQueue,300);return;}try{const sample={symbol:item.symbol,direction:item.direction,duration:item.duration,stake:ask,payout,ratio:payout/ask,spot:item.spot,epoch:item.epoch,quoteEpoch:Math.floor(Date.now()/1000),requestedAt:item.requestedAt,currency:state.account.currency||"USD",longcode:p.longcode||"",proposalId:p.id||null,source:"live-deriv-proposal"};await dbAdd("quotes",sample);state.paperPositions.push({symbol:sample.symbol,direction:sample.direction,duration:sample.duration,stake:sample.stake,payout:sample.payout,entry:sample.spot,startTick:state.ticks.length,remaining:sample.duration,currency:sample.currency,openedAt:sample.epoch});logActivity("SUCCESS","Captured time-stamped "+sample.direction+" quote for "+marketName(sample.symbol)+" / "+sample.duration+" ticks; stake "+fmt(ask)+", payout "+fmt(payout)+".");$("paperStatus").textContent="CAPTURING · "+state.quoteQueue.length+" quotes remaining";await refreshResearchCounts();}catch(e){logActivity("ERROR","Could not save quote snapshot: "+(e.message||e));}finally{if(!state.quoteQueue.length)state.lastQuoteAt=Date.now();setTimeout(pumpPaperQuoteQueue,300);}}
function settlePaperPositions(q,t){for(const p of [...state.paperPositions]){if(p.symbol!==state.symbol)continue;p.remaining--;if(p.remaining>0)continue;const won=p.direction==="CALL"?q>p.entry:q<p.entry,net=won?p.payout-p.stake:-p.stake;const row={symbol:p.symbol,direction:p.direction,status:won?"WON":"LOST",net,currency:p.currency,stake:p.stake,payout:p.payout,entry:p.entry,exit:q,openedAt:p.openedAt,closedAt:t,duration:p.duration};dbAdd("paper",row).then(refreshResearchCounts).then(()=>logActivity("SUCCESS","Paper "+row.status+" settled on "+marketName(row.symbol)+". Net "+fmt(row.net)+" "+row.currency+".")).catch(showError);state.paperPositions=state.paperPositions.filter(x=>x!==p);}}
$("paperCapture").onclick=()=>{if(!state.ws||state.ws.readyState!==WebSocket.OPEN){$("btStatus").textContent="Connect your Deriv account before starting quote capture.";return;}if(!state.symbol){$("btStatus").textContent="Select a Volatility Index first.";return;}state.paperCapture=!state.paperCapture;if(!state.paperCapture){state.quoteQueue=[];state.pendingQuote=null;state.paperPending=false;}logActivity("INFO",state.paperCapture?"Timestamped quote capture started for both directions and all three expiries.":"Quote capture stopped.");$("paperStatus").textContent=state.paperCapture?"ON · capturing CALL/PUT × 5/10/15 ticks":"OFF";$("paperCapture").textContent=state.paperCapture?"Stop live quote snapshot capture":"Start live quote snapshot capture";if(state.paperCapture){$("btStatus").textContent="Quote capture will request both CALL and PUT proposals at 5, 10 and 15 ticks. It does not buy contracts.";startQuoteCycle();}};
$("btSymbol").onchange=()=>{const chosen=$("btSymbol").value;if(chosen&&chosen!==state.symbol&&state.symbols.some(s=>(s.underlying_symbol||s.symbol)===chosen))selectSymbol(chosen);};
$("runBacktest").onclick=async()=>{const button=$("runBacktest");if(state.backtestPending)return;if(!state.ws||state.ws.readyState!==WebSocket.OPEN){$("btStatus").textContent="Connect your Deriv account first. Historical replay uses the public market-data connection.";return;}const symbol=$("btSymbol").value||state.symbol;if(!symbol){$("btStatus").textContent="Select a Volatility Index first.";return;}const count=+$("btCount").value||10000;state.backtestRequestedCount=count;state.backtestStartEpoch=Math.floor(Date.now()/1000)-30*86400;state.backtestEndEpoch="latest";state.backtestTicks=[];state.backtestPending=true;button.disabled=true;button.textContent="Loading history…";$("btStatus").textContent="Requesting historical ticks in pages of up to 2,000 for "+marketName(symbol)+"…";logActivity("INFO","Backtest started: "+marketName(symbol)+", target "+count.toLocaleString()+" ticks, 30-day lookback, "+$("btDuration").value+"-tick duration.");$("btJournal").innerHTML="";armBacktestTimeout();try{requestBacktestPage("latest");}catch(e){clearTimeout(state.backtestTimer);state.backtestTimer=null;state.backtestPending=false;button.disabled=false;button.textContent="Train & validate";$("btStatus").textContent=e.message;}};
function patternFeatures(p,i){
 const avg=(from,to)=>{let z=0;for(let j=from;j<to;j++)z+=Math.abs(p[j]-p[j-1]);return z/Math.max(1,to-from);};
 const m3=p[i]-p[i-3],m10=p[i]-p[i-10],base=avg(i-20,i)||Number.EPSILON;
 const shortVol=avg(i-5,i),longVol=avg(i-20,i),ratio=longVol?shortVol/longVol:1;
 const volatility=ratio>1.4?"HIGH":ratio<0.7?"LOW":"NORMAL";
 let up=0,down=0;for(let j=i-20;j<i;j++){if(p[j]>p[j-1])up++;else if(p[j]<p[j-1])down++;}
 const flow=up-down>3?"BUY":down-up>3?"SELL":"BALANCED";
 const w=p.slice(i-20,i),lo=Math.min(...w),hi=Math.max(...w),pos=hi===lo?0.5:(p[i]-lo)/(hi-lo);
 const location=pos<0.3||pos>0.7?"EDGE":"MID";
 let path=0;for(let j=i-10;j<i;j++)path+=Math.abs(p[j]-p[j-1]);
 const efficiency=path?Math.abs(m10)/path:0;
 const trendMomentum=efficiency>0.55?(m10>0?"TREND_UP":"TREND_DOWN"):(m10>0?"DRIFT_UP":m10<0?"DRIFT_DOWN":"RANGE");
 const reversal=m3*m10<0&&Math.abs(m3)>base*0.8?"REVERSAL":"CONTINUATION";
 return [trendMomentum,volatility,flow,location,reversal].join("|");
}
function wilsonLower(w,n){
 if(!n)return 0;const z=1.96,p=w/n,d=1+z*z/n;
 return (p+z*z/(2*n)-z*Math.sqrt((p*(1-p)+z*z/(4*n))/n))/d;
}
function wilsonUpper(w,n){
 if(!n)return 1;const z=1.96,p=w/n,d=1+z*z/n;
 return (p+z*z/(2*n)+z*Math.sqrt((p*(1-p)+z*z/(4*n))/n))/d;
}
async function runTickReplayForDuration(duration,entryDelay,signalValidity,features,samples,stake,symbol,paperOutcomes=[]){
 const ticks=state.backtestTicks,prices=ticks.map(x=>x.q);
 if(ticks.length<500)throw Error("At least 500 valid ticks are required for pattern discovery.");
 const quoteBuckets={CALL:[],PUT:[]};
 for(const q of samples){if(q.symbol!==symbol||q.duration!==duration||(state.account?.currency&&q.currency!==state.account.currency)||Math.abs(Number(q.stake)-stake)>0.02||!(q.payout>q.stake))continue;if(quoteBuckets[q.direction])quoteBuckets[q.direction].push(q);}
 for(const direction of ["CALL","PUT"])quoteBuckets[direction].sort((a,b)=>Number(a.quoteEpoch??a.epoch)-Number(b.quoteEpoch??b.epoch));
 const quoteFor=(direction,entryTime)=>{
  const arr=quoteBuckets[direction]||[];if(!arr.length)return null;
  let lo=0,hi=arr.length;while(lo<hi){const mid=(lo+hi)>>1;if(Number(arr[mid].quoteEpoch??arr[mid].epoch)<entryTime)lo=mid+1;else hi=mid;}
  let best=null,bestGap=31;for(const idx of [lo-1,lo]){const q=arr[idx];if(!q)continue;const gap=Math.abs(Number(q.quoteEpoch??q.epoch)-Number(entryTime));if(gap<bestGap){best=q;bestGap=gap;}}
  return best?{...best,timeGap:bestGap}:null;
 };
 const observations=[];
 for(let i=21;i<ticks.length-entryDelay-duration-1;i++){
  const entryIndex=i+entryDelay,delta=prices[entryIndex+duration]-prices[entryIndex];
  if(!Number.isFinite(delta)||delta===0)continue;
  observations.push({signalIndex:i,entryIndex,key:features[i],actualDirection:delta>0?"CALL":"PUT",time:ticks[entryIndex].t});
 }
 if(observations.length<200)throw Error("Too few labelled observations for "+duration+" ticks / delay "+entryDelay+" ("+observations.length+").");
 const boundaries=[0.40,0.55,0.70,0.85,1.00].map(x=>Math.floor(ticks.length*x));
 const folds=[],patternTotals=new Map(),discoveryTotals=new Map(),allTrades=[],directionalTrades=[],skip={weakPattern:0,expired:0,confirmationFailed:0,noMatchedQuote:0,negativeExpectedValue:0,overlap:0};
 const learn=training=>{
  // Keep the non-overlapping training sample, but back off to broader feature
  // groups when a five-feature signature is too sparse to estimate reliably.
  const levels=[5,4,3,2,1],minimums={5:15,4:20,3:30,2:40,1:60},learned=[];
  for(const count of levels){
   const groups=new Map();
   for(const o of training){
    const key=o.key.split("|").slice(0,count).join("|");
    if(!groups.has(key))groups.set(key,{CALL:0,PUT:0,total:0});
    const g=groups.get(key);g[o.actualDirection]++;g.total++;
   }
   const models=new Map();
   for(const [key,g] of groups){
    const direction=g.CALL>=g.PUT?"CALL":"PUT",wins=g[direction],rate=wins/g.total,lower=wilsonLower(wins,g.total);
    if(g.total>=minimums[count]&&rate>=0.55&&lower>0.40)models.set(key,{key,direction,train:g.total,trainWins:wins,trainRate:rate,trainLower:lower,featureLevel:count});
   }
   learned.push({count,models});
  }
  return learned;
 };
 for(let fold=0;fold<4;fold++){
  const trainEnd=boundaries[fold],testEnd=boundaries[fold+1];
  const training=observations.filter(o=>o.entryIndex+duration<trainEnd&&o.signalIndex%Math.max(1,duration)===0);
  const testing=observations.filter(o=>o.signalIndex>=trainEnd&&o.entryIndex+duration<testEnd);
  if(training.length<100||!testing.length)continue;
  const learned=learn(training),foldTrades=[],foldDirectional=[],foldSkip={weak:0,expired:0,confirmation:0,noQuote:0,negativeEV:0,overlap:0};
  let lastTradeIndex=-Infinity;
  for(const o of testing){
   let model=null;
   for(const level of learned){
    const key=o.key.split("|").slice(0,level.count).join("|");
    const candidate=level.models.get(key);
    if(candidate){model=candidate;break;}
   }
   if(!model){skip.weakPattern++;foldSkip.weak++;continue;}
   const discoveryId=model.key+"|"+model.direction;
   if(!discoveryTotals.has(discoveryId))discoveryTotals.set(discoveryId,{key:model.key,direction:model.direction,featureLevel:model.featureLevel,folds:new Set(),trades:0,wins:0});
   const discovered=discoveryTotals.get(discoveryId);discovered.folds.add(fold+1);discovered.trades++;if(o.actualDirection===model.direction)discovered.wins++;
   if(entryDelay>signalValidity){skip.expired++;foldSkip.expired++;continue;}
   const entryIndex=o.entryIndex,confirmMove=prices[entryIndex]-prices[o.signalIndex];
   if(entryDelay>0&&((model.direction==="CALL"&&confirmMove<=0)||(model.direction==="PUT"&&confirmMove>=0))){
    skip.confirmationFailed++;foldSkip.confirmation++;continue;
   }
   if(entryIndex<lastTradeIndex+duration){skip.overlap++;foldSkip.overlap++;continue;}
   lastTradeIndex=entryIndex;
   const won=o.actualDirection===model.direction;
   const directionalTrade={key:model.key,featureLevel:model.featureLevel,direction:model.direction,won,signalIndex:o.signalIndex,index:entryIndex,time:o.time,entry:prices[entryIndex],expiry:prices[entryIndex+duration],fold:fold+1,entryDelay,signalValidity,duration,trainObservations:model.train,trainWins:model.trainWins,trainRate:model.trainRate,trainWilsonLower:model.trainLower};
   foldDirectional.push(directionalTrade);directionalTrades.push(directionalTrade);
   const patternId=model.key+"|"+model.direction;
   if(!patternTotals.has(patternId))patternTotals.set(patternId,{key:model.key,direction:model.direction,folds:new Set(),trades:0,wins:0,net:0,calibrated:0,conservativePositive:0});
   const total=patternTotals.get(patternId);total.folds.add(fold+1);total.trades++;if(won)total.wins++;
   const quote=quoteFor(model.direction,ticks[entryIndex].t);
   if(!quote){skip.noMatchedQuote++;foldSkip.noQuote++;continue;}
   const expectedValue=model.trainRate*Number(quote.payout)-Number(quote.stake);
   const conservativeEV=model.trainLower*Number(quote.payout)-Number(quote.stake);
   if(!(expectedValue>0)){skip.negativeExpectedValue++;foldSkip.negativeEV++;continue;}
   const pnl=won?Number(quote.payout)-Number(quote.stake):-Number(quote.stake);
   const trade={...directionalTrade,expectedValue,conservativeEV,quoteStake:Number(quote.stake),quotePayout:Number(quote.payout),quoteEpoch:Number(quote.epoch),quoteTimeGap:quote.timeGap,pnl};
   foldTrades.push(trade);allTrades.push(trade);total.net+=pnl;total.calibrated++;if(conservativeEV>0)total.conservativePositive++;
  }
  const wins=foldDirectional.filter(t=>t.won).length,net=foldTrades.reduce((a,t)=>a+t.pnl,0),grossWin=foldTrades.reduce((a,t)=>a+Math.max(0,t.pnl),0),grossLoss=foldTrades.reduce((a,t)=>a+Math.max(0,-t.pnl),0);
  folds.push({fold:fold+1,trainingObservations:training.length,testObservations:testing.length,trades:foldDirectional.length,wins,winRate:foldDirectional.length?wins/foldDirectional.length:0,net,calibrated:foldTrades.length,profitFactor:grossLoss?grossWin/grossLoss:(grossWin?Infinity:0),skipped:foldSkip});
 }
 const ranked=[...patternTotals.values()].map(x=>({...x,folds:[...x.folds],winRate:x.trades?x.wins/x.trades:0,lower:wilsonLower(x.wins,x.trades),upper:wilsonUpper(x.wins,x.trades),expectancy:x.calibrated?x.net/x.calibrated:null,conservativeCoverage:x.trades?x.conservativePositive/x.trades:0})).sort((a,b)=>(b.expectancy??-Infinity)-(a.expectancy??-Infinity)||b.lower-a.lower||b.trades-a.trades);
 const priorRuns=(await dbAll("runs")).filter(r=>r.method==="walk-forward-hierarchical-backoff-v5-split-evidence"&&r.symbol===symbol&&r.duration===duration&&r.entryDelay===entryDelay&&r.signalValidity===signalValidity).sort((a,b)=>String(b.trainedAt).localeCompare(String(a.trainedAt)));
 const previous=priorRuns[0]||null,previousPatterns=new Map((previous?.patternSnapshot||[]).map(p=>[p.key+"|"+p.direction,p]));
 const discoveryRanked=[...discoveryTotals.values()].map(x=>({...x,folds:[...x.folds],winRate:x.trades?x.wins/x.trades:0,lower:wilsonLower(x.wins,x.trades)}));const currentPatterns=new Map(discoveryRanked.map(p=>[p.key+"|"+p.direction,p]));
 const comparison={new:[],improved:[],deteriorating:[],stable:[],disappeared:[]};
 for(const [id,p] of currentPatterns){
  const old=previousPatterns.get(id);if(!old){comparison.new.push(p);continue;}
  const delta=(p.winRate-(Number(old.winRate)||0))*100,lowerDelta=(p.lower-(Number(old.wilsonLower95)||0))*100;
  if(delta>=3&&lowerDelta>=-1)comparison.improved.push({...p,delta});
  else if(delta<=-3||lowerDelta<=-4)comparison.deteriorating.push({...p,delta});
  else comparison.stable.push({...p,delta});
 }
 for(const [id,p] of previousPatterns)if(!currentPatterns.has(id))comparison.disappeared.push(p);
 const trades=directionalTrades.length,wins=directionalTrades.filter(t=>t.won).length,calibratedTrades=allTrades.length,net=allTrades.reduce((a,t)=>a+t.pnl,0),grossWin=allTrades.reduce((a,t)=>a+Math.max(0,t.pnl),0),grossLoss=allTrades.reduce((a,t)=>a+Math.max(0,-t.pnl),0);
 const pf=grossLoss?grossWin/grossLoss:(grossWin?Infinity:0),expectancy=calibratedTrades?net/calibratedTrades:null;
 const positiveFolds=folds.filter(x=>x.trades>0&&x.winRate>0.5).length;
 const qualified=ranked.filter(x=>x.trades>=30&&x.folds.length>=3&&x.lower>0.50);
 const settledPaper=paperOutcomes.filter(x=>x.source==="model-signal-linked"&&x.symbol===symbol&&Number(x.duration)===duration&&["WON","LOST"].includes(x.status)&&Number.isFinite(Number(x.net)));
 const paperTrades=settledPaper.length,paperWins=settledPaper.filter(x=>x.status==="WON").length,paperNet=settledPaper.reduce((a,x)=>a+Number(x.net),0),paperGrossWin=settledPaper.reduce((a,x)=>a+Math.max(0,Number(x.net)),0),paperGrossLoss=settledPaper.reduce((a,x)=>a+Math.max(0,-Number(x.net)),0),paperPF=paperGrossLoss?paperGrossWin/paperGrossLoss:(paperGrossWin?Infinity:0),paperExpectancy=paperTrades?paperNet/paperTrades:null;
 let paperEquity=0,paperPeak=0,paperDD=0;for(const x of [...settledPaper].sort((a,b)=>Number(a.closedAt||0)-Number(b.closedAt||0))){paperEquity+=Number(x.net);paperPeak=Math.max(paperPeak,paperEquity);paperDD=Math.max(paperDD,paperPeak-paperEquity);}
 const paperEvidenceReady=paperTrades>=100&&paperNet>0&&paperPF>1&&paperExpectancy>0;
 const riskProfiles=[];
 const configuredPeriod=Math.max(15,Number(state.tradePeriodMinutes)||1440),configuredMax=Math.max(1,Number(state.maxTradesPerPeriod)||20),configuredLoss=Math.max(0.5,Number(state.dailyLossLimit)||10);
 const dailyStops=[configuredLoss*0.5,configuredLoss,configuredLoss*2],periodCaps=[Math.max(1,Math.floor(configuredMax*0.5)),configuredMax,Math.min(100,configuredMax*2)];
 for(const dailyStop of dailyStops){
  for(const maxPerPeriod of [...new Set(periodCaps)]){
   const daily={};let period=[],pnl=0,peak=0,maxDD=0,taken=0,skippedDaily=0,skippedFrequency=0;
   for(const t of allTrades){
    const day=new Date(t.time*1000).toISOString().slice(0,10);
    period=period.filter(x=>x.time>t.time-configuredPeriod*60);
    if((daily[day]||0)<=-dailyStop){skippedDaily++;continue;}
    if(period.length>=maxPerPeriod){skippedFrequency++;continue;}
    daily[day]=(daily[day]||0)+t.pnl;pnl+=t.pnl;period.push(t);taken++;peak=Math.max(peak,pnl);maxDD=Math.max(maxDD,peak-pnl);
   }
   riskProfiles.push({dailyLossLimit:+dailyStop.toFixed(2),maxTradesPerPeriod:maxPerPeriod,tradePeriodMinutes:configuredPeriod,trades:taken,skippedDaily,skippedFrequency,net:pnl,maxDrawdown:maxDD,expectancy:taken?pnl/taken:null});
  }
 }
 riskProfiles.sort((a,b)=>b.net-a.net||a.maxDrawdown-b.maxDrawdown);
 const promoted=false; // Directional discovery is not execution approval; generic quote-capture outcomes are not signal-linked.
 const comparisonRows=[["NEW",comparison.new],["IMPROVED",comparison.improved],["DETERIORATING",comparison.deteriorating],["STABLE / MIXED",comparison.stable],["DISAPPEARED / NOT REDISCOVERED",comparison.disappeared]].map(([label,items])=>"<div class='trade'><b>"+label+"</b> · "+items.length+(items.length?": "+items.slice(0,6).map(p=>escapeHtml(p.direction+" "+p.key+(Number.isFinite(p.delta)?" ("+(p.delta>0?"+":"")+p.delta.toFixed(1)+" pp)":""))).join(" · "):"")+"</div>").join("");
 const foldRows=folds.map(x=>"<div class='trade'><b>Fold "+x.fold+"</b> · "+x.trades+" directional selections · "+(100*x.winRate).toFixed(1)+"% wins · "+x.calibrated+" historical quote-calibrated · estimated net "+fmt(x.net)+" · skipped weak "+x.skipped.weak+", confirmation "+x.skipped.confirmation+", no quote "+x.skipped.noQuote+", negative EV "+x.skipped.negativeEV+"</div>").join("");
 const patternRows=ranked.slice(0,12).map(x=>{const ex=directionalTrades.filter(t=>t.key===x.key&&t.direction===x.direction).slice(0,2);const detail=ex.map(t=>"signal "+t.signalIndex+" → entry "+t.index+" @ "+fmt(t.entry)+" → expiry "+fmt(t.expiry)+" "+(t.won?"WIN":"LOSS")).join("; ");return "<div class='trade'><b>"+escapeHtml(x.direction)+"</b> · "+escapeHtml(x.key)+" · "+x.wins+"/"+x.trades+" ("+(100*x.winRate).toFixed(1)+"%) · Wilson 95% CI "+(100*x.lower).toFixed(1)+"–"+(100*x.upper).toFixed(1)+"% · "+x.folds.length+"/4 folds · "+(qualified.includes(x)?"DIRECTIONALLY QUALIFIED":"NOT QUALIFIED")+"<br><small>"+escapeHtml(detail)+"</small></div>";}).join("");
 const modelId=symbol+"|"+duration+"|delay-"+entryDelay+"|valid-"+signalValidity,runId=modelId+"|"+Date.now();
 const learnedPatterns=learn(observations).flatMap(level=>[...level.models.values()].map(m=>({...m,featureLevel:level.count}))).sort((a,b)=>b.featureLevel-a.featureLevel||b.train-a.train); const livePatterns=learnedPatterns.filter(m=>qualified.some(q=>q.key===m.key&&q.direction===m.direction)); const demoPatterns=discoveryRanked.filter(p=>p.trades>=30&&p.folds.length>=3&&p.winRate>=0.52&&p.lower>0.40).map(p=>{const trained=learnedPatterns.find(m=>m.key===p.key&&m.direction===p.direction);return trained?{...trained,oosTrades:p.trades,oosWins:p.wins,oosWinRate:p.winRate,oosLower:p.lower,oosFolds:p.folds.length}:null;}).filter(Boolean);
 const modelRecord={id:modelId,symbol,duration,entryDelay,signalValidity,executionApproved:false,demoExplorationEnabled:demoPatterns.length>0,demoPatterns,runId,trainedAt:new Date().toISOString(),tickCount:ticks.length,historyStart:ticks[0]?.t,historyEnd:ticks.at(-1)?.t,method:"walk-forward-hierarchical-backoff-v5-split-evidence",livePatterns,folds,skip,validationTrades:trades,validationWins:wins,directionalWinRate:trades?wins/trades:0,historicalQuoteTrades:calibratedTrades,historicalQuoteNet:net,forwardPaperTrades:paperTrades,forwardPaperWins:paperWins,forwardPaperNet:paperNet,forwardPaperExpectancy:paperExpectancy,forwardPaperProfitFactor:Number.isFinite(paperPF)?paperPF:null,netExpectancy:expectancy,profitFactor:Number.isFinite(pf)?pf:null,patternSnapshot:discoveryRanked.map(x=>({key:x.key,direction:x.direction,trades:x.trades,wins:x.wins,winRate:x.winRate,wilsonLower95:x.lower,wilsonUpper95:x.upper,folds:x.folds.length})),comparison:{new:comparison.new.length,improved:comparison.improved.length,deteriorating:comparison.deteriorating.length,stable:comparison.stable.length,disappeared:comparison.disappeared.length,previousRunId:previous?.runId||null},riskProfiles,qualifiedPatterns:qualified.map(x=>({key:x.key,direction:x.direction,trades:x.trades,wins:x.wins,winRate:x.winRate,wilsonLower95:x.lower,folds:x.folds.length,expectancy:x.expectancy})),promoted};
 await dbPut("models",modelRecord);await dbAdd("runs",modelRecord);
 const status=qualified.length?"Directional patterns found — require signal-linked forward paper validation.":"No directional pattern passed the evidence gate."
 $("btJournal").innerHTML="<div class='trade'><b>"+duration+" ticks · "+entryDelay+" tick entry delay · "+signalValidity+" tick validity</b> · "+status+"</div><div class='trade'><b>Historical directional validation</b> · "+trades+" selected / "+observations.length+" labelled · "+wins+" wins · "+(trades?((100*wins/trades).toFixed(1)+"%"):"—")+" · "+qualified.length+" directionally qualified patterns · Wilson 95% confidence interval shown per pattern</div><div class='trade'><b>Historical payout calibration</b> · "+calibratedTrades+" time-matched quote trades · net "+fmt(net)+" · PF "+(Number.isFinite(pf)?pf.toFixed(2):"∞")+" · expectancy "+fmt(expectancy)+" · excluded from directional accuracy</div><div class='trade'><b>Forward paper settlements</b> · "+paperTrades+" settled contracts · "+paperWins+" wins · "+(paperTrades?(100*paperWins/paperTrades).toFixed(1)+"%":"—")+" · net "+fmt(paperNet)+" · PF "+(Number.isFinite(paperPF)?paperPF.toFixed(2):"∞")+" · expectancy "+fmt(paperExpectancy)+" · max drawdown "+fmt(paperDD)+" · "+(paperEvidenceReady?"baseline sample threshold reached; still not strategy approval":"baseline sample or profitability threshold not reached")+"</div><div class='trade'><b>Walk-forward folds</b></div>"+(foldRows||"No valid folds.")+"<div class='trade'><b>Pattern reliability and examples</b></div>"+(patternRows||"No pattern passed the directional evidence filters.")+"<div class='trade'><b>Pattern changes vs previous matching configuration</b></div>"+comparisonRows+"<div class='trade'><b>Trade avoidance decisions</b> · weak pattern "+skip.weakPattern+" · expired "+skip.expired+" · confirmation failed "+skip.confirmationFailed+" · no time-matched quote "+skip.noMatchedQuote+" · negative expected value "+skip.negativeExpectedValue+" · overlapping "+skip.overlap+"</div>";
 return {duration,entryDelay,signalValidity,trades,wins,winRate:trades?wins/trades:0,calibratedTrades,net,expectancy,profitFactor:pf,paperTrades,paperWins,paperNet,paperWinRate:paperTrades?paperWins/paperTrades:0,paperExpectancy,paperProfitFactor:paperPF,paperDrawdown:paperDD,qualified:qualified.length,promoted,skip,riskProfiles,record:modelRecord};
}
async function evaluateLiveResearchSignal(){
 if(!state.auto||state.stopped||!state.account||!state.gatewayConnected||!state.ws||state.ws.readyState!==WebSocket.OPEN||!state.symbol||state.researchEvalBusy||state.accountType!=="demo"&&state.accountType!=="real")return;
 if(state.ticks.length<25)return;
 const prices=state.ticks.map(x=>x.q),features=patternFeatures(prices,prices.length-1);
 if(!features)return;
 state.researchEvalBusy=true;
 try{
  const models=await dbAll("models");
  for(const duration of [5,10,15]){
   const model=models.filter(m=>m.symbol===state.symbol&&m.duration===duration&&m.entryDelay===0&&m.method==="walk-forward-hierarchical-backoff-v5-split-evidence"&&(state.accountType==="demo"?Array.isArray(m.demoPatterns)&&m.demoPatterns.length>0:m.executionApproved===true&&Array.isArray(m.livePatterns)&&m.livePatterns.length>0)).sort((a,b)=>String(b.trainedAt).localeCompare(String(a.trainedAt)))[0];
   if(!model)continue;
   const candidates=state.accountType==="demo"?model.demoPatterns:model.livePatterns;
   const match=candidates.filter(p=>features.split("|").slice(0,p.featureLevel).join("|")===p.key&&(state.accountType==="demo"||model.qualifiedPatterns?.some(q=>q.key===p.key&&q.direction===p.direction))).sort((a,b)=>b.featureLevel-a.featureLevel||b.train-a.train)[0];
   if(!match)continue;
   const signalKey=[model.runId,duration,match.key,match.direction].join("|");
   if(state.researchLastSignal[duration]===signalKey)continue;
   state.researchLastSignal[duration]=signalKey;
   logActivity("INFO",(state.accountType==="demo"?"DEMO EXPLORATION signal":"Validated model signal")+": "+marketName(state.symbol)+" · "+match.direction+" · "+duration+" ticks · "+match.key+" · training n="+match.train+" · walk-forward n="+(match.oosTrades||0)+". Checking live payout before purchase.");
   const order=await api("/api/gateway/execute",{method:"POST",body:JSON.stringify({accountId:state.account.accountId,clientOrderId:crypto.randomUUID(),symbol:state.symbol,direction:match.direction,duration,durationUnit:"t",minimumWinProbability:state.accountType==="demo"?Number(match.oosLower||0):undefined})});
   state.openContracts++;$("open").textContent=String(state.openContracts);
   state.journal.unshift({id:order.contractId,side:match.direction,stake:order.stake,status:"OPEN",time:new Date().toLocaleTimeString(),symbol:state.symbol,duration});
   $("signals").textContent=String((Number($("signals").textContent)||0)+1);
   renderJournal();
   logActivity("SUCCESS",state.accountType.toUpperCase()+" DERIV ORDER ACCEPTED · contract "+order.contractId+" · "+match.direction+" · "+marketName(state.symbol)+" · "+duration+" ticks · stake "+fmt(order.stake)+" · quoted payout "+fmt(order.payout)+".");
   await syncGatewayStatus();
   break;
  }
 }catch(e){
  logActivity("ERROR","Actual order was not confirmed: "+(e.message||e));
  if(/daily loss limit|permission is OFF|gateway disconnected|reconciled/i.test(e.message||""))emergencyStop("EXECUTION SAFETY STOP · "+e.message);
 }finally{state.researchEvalBusy=false;}
}
async function runTickReplay(){
 const ticks=state.backtestTicks;if(ticks.length<500)throw Error("At least 500 ticks are required.");
 const symbol=$("btSymbol").value||state.symbol,stake=+$("btStake").value||1;
 if(!Number.isFinite(stake)||stake<=0)throw Error("Enter a valid positive research stake.");
 const samples=(await dbAll("quotes")).filter(q=>q.symbol===symbol&&q.stake>0&&q.payout>q.stake);
 const paperOutcomes=await dbAll("paper");
 const prices=ticks.map(x=>x.q),features=Array(prices.length);
 for(let i=21;i<prices.length;i++)features[i]=patternFeatures(prices,i);
 const variants=[];
 for(const duration of [5,10,15])for(const entryDelay of [0,1,2])for(const signalValidity of [1,2,3]){

  $("btStatus").textContent="Testing "+duration+" ticks · "+entryDelay+" tick delay · "+signalValidity+" tick validity…";
  logActivity("INFO","Research experiment: "+marketName(symbol)+" · expiry "+duration+" · entry delay "+entryDelay+" · validity "+signalValidity+".");
  const result=await runTickReplayForDuration(duration,entryDelay,signalValidity,features,samples,stake,symbol,paperOutcomes);
  variants.push(result);
  $("btAdvanced").innerHTML=variants.map(r=>"<div class='trade'><b>"+r.duration+" ticks · delay "+r.entryDelay+" · validity "+r.signalValidity+"</b> · "+r.trades+" directional selections · "+(100*r.winRate).toFixed(1)+"% directional wins · "+r.calibratedTrades+" historical quote matches · forward paper "+r.paperTrades+" settled · "+r.qualified+" directional patterns qualified · not execution-approved</div>").join("");
 }
 const best=variants.filter(x=>x.trades>=30&&x.qualified>0).sort((a,b)=>b.winRate-a.winRate||b.trades-a.trades)[0];
 // Always show directional evidence when it exists, even if no pattern passed qualification.
 // This fallback is descriptive only and must never be treated as a strategy approval.
 const displayRun=best||variants.filter(x=>x.trades>=30).sort((a,b)=>b.trades-a.trades||b.winRate-a.winRate)[0];
 const profile=best?.riskProfiles?.[0];
 $("btAdvanced").innerHTML+="<div class='trade'><b>Best directional research configuration</b> · "+(best?best.duration+" ticks · delay "+best.entryDelay+" · validity "+best.signalValidity+" · "+(100*best.winRate).toFixed(1)+"% directional accuracy across "+best.trades+" selections. Directional evidence only; no execution approval.":"No configuration met the minimum directional sample and confidence requirements.")+"</div>";
 if(best&&profile)$("btAdvanced").innerHTML+="<div class='trade'><b>Historical quote-calibrated risk sensitivity only</b> · daily loss stop "+fmt(profile.dailyLossLimit)+ " · max "+profile.maxTradesPerPeriod+" trades per "+profile.tradePeriodMinutes+" minutes · "+profile.trades+" accepted · net "+fmt(profile.net)+" · max drawdown "+fmt(profile.maxDrawdown)+". This is a historical simulation, not an automatic change to your account settings.</div>";
 $("btTrades").textContent=displayRun?String(displayRun.trades):"—";$("btWin").textContent=displayRun?(100*displayRun.winRate).toFixed(1)+"%":"—";$("btNet").textContent=best&&best.paperTrades?fmt(best.paperNet):"Uncalibrated";$("btExp").textContent=best&&best.paperTrades?fmt(best.paperExpectancy):"Uncalibrated";$("btPF").textContent=best&&best.paperTrades?(Number.isFinite(best.paperProfitFactor)?best.paperProfitFactor.toFixed(2):"∞"):"—";$("btDD").textContent=best&&best.paperTrades?fmt(best.paperDrawdown):"—";$("btQuotes").textContent=samples.length+" live quotes captured";$("btCoverage").textContent=displayRun?displayRun.trades+" directional selections · "+displayRun.calibratedTrades+" historical quote-calibrated trades · "+displayRun.paperTrades+" forward paper settlements":"0 directional selections";$("btOosNet").textContent=best&&best.paperTrades?fmt(best.paperNet):"Uncalibrated";$("btOosWin").textContent=best&&best.paperTrades?(100*best.paperWinRate).toFixed(1)+"%":"—";$("btCI").textContent=displayRun?((100*wilsonLower(displayRun.wins,displayRun.trades)).toFixed(1)+"% directional Wilson lower"):"—";
 $("btStatus").textContent="Completed "+variants.length+" experiments for "+marketName(symbol)+". Historical directional validation is independent of live payout quotes. Forward paper settlements are reported separately and are not yet linked to model-generated signals. No configuration is authorised for trading.";
 logActivity("SUCCESS","Completed "+variants.length+" split-evidence experiments for "+marketName(symbol)+": directional walk-forward, historical quote calibration and forward paper settlement summaries.");
}
init().catch(showError);
