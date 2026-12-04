const $ = id => document.getElementById(id);
const state = { ws:null, connected:false, account:null, symbols:[], symbol:null, ticks:[], candles:[], auto:false, stopped:true, signal:null, proposal:null, openContracts:0, journal:[], dayStartBalance:null, dayPnl:0, proposalBusy:false, lastTradeAt:0, supportedContracts:[], lastSignalCandle:null };
const VOL_RE = /^(R_(10|25|50|75|100)|1HZ(10|25|50|75|100)V)$/;

function send(obj){ if(!state.ws || state.ws.readyState!==WebSocket.OPEN) throw new Error("Trading connection is not open."); state.ws.send(JSON.stringify(obj)); }
function showError(e){ $("marketStatus").textContent = e.message || String(e); }
function fmt(n){ return Number.isFinite(Number(n)) ? Number(n).toFixed(2) : "—"; }
function setConnection(ok,label){ state.connected=ok; $("connection").textContent=label; $("dot").style.background=ok?"#42d6a0":"#65748a"; }
async function api(path,opts={}){ const r=await fetch(path,{...opts,headers:{"Content-Type":"application/json",...(opts.headers||{})}}); const j=await r.json(); if(!r.ok) throw new Error(j.error||"Request failed"); return j; }

async function init(){
  const c=await api("/api/config"); $("authHint").textContent=c.configured?`Secure OAuth redirect: ${c.redirectUri}`:"Set Deriv OAuth client ID and public HTTPS URL in the server environment first.";
  const s=await api("/api/session");
  if(s.connected){ $("connection").textContent="Authorised — choose demo account"; $("connect").textContent="Reconnect Deriv"; }
  if(new URLSearchParams(location.search).has("connected")) history.replaceState({}, "", "/");
}
$("connect").onclick=()=>location.href="/auth/login";
$("refresh").onclick=()=>loadAccounts();

async function loadAccounts(){
  const j=await api("/api/accounts");
  const a=j.accounts||[];
  if(!a.length) throw new Error("No verified demo Options account was returned. Check that your Deriv profile has a demo Options account.");
  state.account=a[0]; $("balance").textContent=state.account.balance!=null?`${fmt(state.account.balance)} ${state.account.currency||""}`:"Demo account connected";
  $("connection").textContent=`Demo account · ${state.account.accountId}`;
  await connectDemo();
}
async function connectDemo(){
  const {url}=await api("/api/demo/otp",{method:"POST",body:JSON.stringify({accountId:state.account.accountId})});
  if(!url.includes("/ws/demo")) throw new Error("Safety check failed: non-demo WebSocket endpoint.");
  state.ws=new WebSocket(url);
  state.ws.onopen=()=>{
    setConnection(true,"Connected to demo");
    send({active_symbols:"brief",req_id:1});
    send({balance:1,subscribe:1,req_id:2});
    send({portfolio:1,req_id:3});
    $("auto").disabled=false;
    $("stop").disabled=false;
  };
  state.ws.onmessage=e=>onMessage(JSON.parse(e.data));
  state.ws.onerror=()=>showError(new Error("WebSocket connection error."));
  state.ws.onclose=()=>{setConnection(false,"Disconnected");state.auto=false;state.stopped=true;updateAuto();};
}
function onMessage(m){
  if(m.error){ showError(new Error(m.error.message||"Deriv API error")); return; }
  if(m.msg_type==="active_symbols"){
    state.symbols=(m.active_symbols||[]).filter(s=>VOL_RE.test(s.underlying_symbol||s.symbol));
    renderMarkets();
    if(!state.symbol && state.symbols.length) selectSymbol(state.symbols[0].underlying_symbol||state.symbols[0].symbol);
  }
  if(m.msg_type==="history" && m.history?.candles){
    state.candles = m.history.candles.map(c=>({
      epoch:Number(c.epoch), open:Number(c.open), high:Number(c.high), low:Number(c.low), close:Number(c.close)
    })).filter(c=>[c.epoch,c.open,c.high,c.low,c.close].every(Number.isFinite)).slice(-500);
    $("marketStatus").textContent=`Loaded ${state.candles.length} historical 1-minute candles · waiting for live ticks`;
    evaluate();
  }
  if(m.msg_type==="contracts_for"){
    state.supportedContracts=(m.contracts_for?.available||[]).map(c=>c.contract_type);
    $("marketStatus").textContent=`${state.symbol} · available contracts: ${state.supportedContracts.join(", ")||"none returned"}`;
  }
  if(m.msg_type==="tick" && m.tick){
    const q=Number(m.tick.quote), t=Number(m.tick.epoch);
    if(Number.isFinite(q)){state.ticks.push({q,t}); if(state.ticks.length>600)state.ticks.shift(); $("quote").textContent=fmt(q); buildCandle({q,t}); evaluate();}
  }
  if(m.msg_type==="balance" && m.balance){ $("balance").textContent=`${fmt(m.balance.balance)} ${m.balance.currency||""}`; if(state.dayStartBalance===null)state.dayStartBalance=Number(m.balance.balance); }
  if(m.msg_type==="proposal" && m.proposal?.id && state.proposalBusy){
    const p=m.proposal;
    if(state.auto && !state.stopped && state.signal && state.signal.direction===state.pendingDirection) buyProposal(p,m.subscription?.id);
  }
  if(m.msg_type==="buy" && m.buy){
    state.openContracts++; $("open").textContent=state.openContracts;
    state.journal.unshift({id:m.buy.contract_id,side:state.pendingDirection,stake:state.pendingStake,status:"OPEN",time:new Date().toLocaleTimeString()});
    renderJournal();
    send({proposal_open_contract:1,contract_id:m.buy.contract_id,subscribe:1});
    state.proposalBusy=false; state.lastTradeAt=Date.now();
  }
  if(m.msg_type==="proposal_open_contract" && m.proposal_open_contract){
    const c=m.proposal_open_contract;
    if(c.is_sold || c.status==="sold" || c.is_expired){
      state.openContracts=Math.max(0,state.openContracts-1);$("open").textContent=state.openContracts;
      const profit=Number(c.profit||0);state.dayPnl+=profit;$("pnl").textContent=fmt(state.dayPnl);
      const row=state.journal.find(x=>String(x.id)===String(c.contract_id));
      if(row){row.status=profit>=0?"WON":"LOST";row.profit=profit;}
      renderJournal();
      if(state.dayPnl<=-10) emergencyStop("Daily loss limit reached.");
    }
  }
}
function renderMarkets(){
  const host=$("markets");host.innerHTML="";
  state.symbols.forEach(s=>{
    const sym=s.underlying_symbol||s.symbol, b=document.createElement("button");
    b.className="chip"+(state.symbol===sym?" active":"");b.textContent=sym;b.onclick=()=>selectSymbol(sym);host.append(b);
  });
  if(!state.symbols.length)host.textContent="No matching Volatility Indices currently listed by Deriv.";
}
function selectSymbol(sym){
  state.symbol=sym;state.ticks=[];state.candles=[];$("selectedSymbol").textContent=sym;$("marketStatus").textContent="Loading history and live ticks…";renderMarkets();
  send({ticks_history:sym,count:500,end:"latest",style:"candles",granularity:60,req_id:4});
  send({ticks:sym,subscribe:1,req_id:5});
}
function buildCandle(t){
  const minute=Math.floor(t.t/60)*60, last=state.candles.at(-1);
  if(!last||last.epoch!==minute)state.candles.push({epoch:minute,open:t.q,high:t.q,low:t.q,close:t.q});
  else{last.high=Math.max(last.high,t.q);last.low=Math.min(last.low,t.q);last.close=t.q;}
  if(state.candles.length>500)state.candles.shift();
}
function ema(values,period){if(values.length<period)return null;const k=2/(period+1);let v=values.slice(0,period).reduce((a,b)=>a+b,0)/period;for(const x of values.slice(period))v=x*k+v*(1-k);return v;}
function evaluate(){
  const closes=state.candles.map(c=>c.close);
  if(closes.length<80){$("marketStatus").textContent=`Collecting candles: ${closes.length}/80`;return;}
  const fast=ema(closes.slice(-80),9), slow=ema(closes.slice(-80),21);
  const recent=state.candles.slice(-20), prior=state.candles.slice(-40,-20);
  const hi=Math.max(...prior.map(c=>c.high)), lo=Math.min(...prior.map(c=>c.low));
  const c=recent.at(-1), prev=recent.at(-2);
  const range=Math.max(...recent.map(x=>x.high-x.low));
  const upSweep=c.low<lo && c.close>lo, downSweep=c.high>hi && c.close<hi;
  const bullish=c.close>prev.high && c.close>c.open, bearish=c.close<prev.low && c.close<c.open;
  const trendUp=fast>slow, trendDown=fast<slow;
  const direction=(trendUp&&upSweep&&bullish)?"CALL":(trendDown&&downSweep&&bearish)?"PUT":null;
  const aligned=Boolean(direction);
  $("trend").textContent=trendUp?"Bullish":trendDown?"Bearish":"Flat";
  $("liquidity").textContent=upSweep?"Low sweep":downSweep?"High sweep":"No sweep";
  $("structure").textContent=bullish?"Bullish break":bearish?"Bearish break":"No displacement";
  $("statsCheck").textContent=range>0?"Volatility measured":"Insufficient";
  state.signal=aligned?{direction,score:4,range}:null;
  if(aligned && state.lastSignalCandle!==c.epoch){
    state.lastSignalCandle=c.epoch;
    $("signals").textContent=String(Number($("signals").textContent)+1);
  }
  $("signal").textContent=aligned?`SETUP DETECTED · ${direction} · awaiting execution checks`:"NO TRADE · confirmations not aligned";
  $("signal").className="signal"+(aligned?" good":"");
  $("marketStatus").textContent=`${closes.length} candles · 1-minute analysis · ${state.ticks.length} live ticks`;
  $("signals").textContent=String(Number($("signals").textContent)+(aligned?1:0));
  if(state.auto&&aligned&&Date.now()-state.lastTradeAt>60000&&state.openContracts===0&&!state.proposalBusy)requestProposal(direction);
}
function requestProposal(direction){
  const stake=Number($("stake").value);
  if(!Number.isFinite(stake)||stake<=0||stake>10)return showError(new Error("Stake must be above zero and no more than 10 demo currency units."));
  state.pendingDirection=direction;state.pendingStake=stake;state.proposalBusy=true;
  const d=$("duration").value, unit=d.endsWith("m")?"m":"t", duration=Number(d.replace("m",""));
  send({proposal:1,amount:stake,basis:"stake",contract_type:direction,currency:state.account.currency||"USD",duration,duration_unit:unit,underlying_symbol:state.symbol,subscribe:1,req_id:20});
}
function buyProposal(p,subscriptionId){
  if(state.openContracts>0||state.stopped||!state.auto)return;
  const stake=Number(state.pendingStake);
  if(!Number.isFinite(Number(p.ask_price))||Number(p.ask_price)>stake+0.000001){state.proposalBusy=false;return showError(new Error("Proposal price exceeded configured stake. Trade skipped."));}
  send({buy:p.id,price:Number(p.ask_price),req_id:21});
  if(subscriptionId)send({forget:subscriptionId});
}
function updateAuto(){$("autoStatus").textContent=state.auto?"ON":"OFF";$("auto").textContent=state.auto?"Disable demo auto-trading":"Enable demo auto-trading";$("auto").className=state.auto?"danger":"";}
$("auto").onclick=()=>{
  if(!state.connected)return;
  if(state.auto){state.auto=false;state.stopped=true;updateAuto();return;}
  if(state.candles.length<80)return showError(new Error("Wait until at least 80 one-minute candles are loaded."));
  if(!state.symbol)return showError(new Error("Select a Volatility Index first."));
  state.auto=true;state.stopped=false;updateAuto();
};
$("stop").onclick=()=>emergencyStop("Emergency stop activated.");
function emergencyStop(reason){state.auto=false;state.stopped=true;state.proposalBusy=false;updateAuto();$("signal").textContent=reason;$("signal").className="signal bad";}
function renderJournal(){
  $("journal").innerHTML=state.journal.length?state.journal.slice(0,20).map(x=>`<div class="trade"><b>${x.side||"—"}</b> · ${x.status} · ${x.time} ${x.profit!==undefined?`· P/L ${fmt(x.profit)}`:""}</div>`).join(""):"No trades recorded.";
}
init().catch(showError);
