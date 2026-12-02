// HEXWATCH · ELYSIUM: live AI observatory for Elysium (Kinetiq's Hyperliquid L2, chain 99901).
// Everything is read from the chain itself: launches on every launchpad (v4 hooks on 6 PoolManagers + V3 factories),
// pools, prices, volume, whale trades, threat signals, swap tests. Serves the web UI, a JSON API, an SSE stream and the
// AI endpoint. Node 18+, no dependencies.
const http = require("http");
const fs = require("fs");
const path = require("path");
const R = require("./lib/rpc");
const { CHAIN, lc } = require("./lib/chain");
const registry = require("./lib/registry");
const scanner = require("./lib/scanner");
const swaptest = require("./lib/swaptest");
const { createThreat } = require("./lib/threat");
const { createAI } = require("./lib/ai");
const { createWatch } = require("./lib/watch");
const { createCluster } = require("./lib/cluster");
const { createHolder } = require("./lib/holder");

// ---- live settings: values saved from /admin override Railway Variables and apply at once, with no restart.
// They live in CONFIG_FILE (on the Railway Volume) so they survive redeploys. Only these keys can be changed live.
const LIVE_KEYS = ["TOKEN_CA", "TOKEN_TICKER", "LAUNCHPAD_NAME", "LAUNCHPAD_URL", "PROJECT_X", "TELEGRAM_URL", "WEBSITE_URL", "DEV_NAME", "DEV_X", "DEV_ROLE", "DEV_BIO", "DEV_WALLET", "BURN_TX", "BRAND_NAME", "BRAND_SUB", "PROJECT_NAME", "SITE_TITLE", "SITE_DESCRIPTION"];
const CONFIG_FILE = process.env.CONFIG_FILE || (process.env.WATCH_FILE ? path.join(path.dirname(process.env.WATCH_FILE), "config.json") : path.join(__dirname, "data", "config.json"));
let OVR = {};
try { const j = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); for (const k of LIVE_KEYS) if (typeof j[k] === "string") OVR[k] = j[k]; } catch (_) {}
function saveOverrides() { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); const tmp = CONFIG_FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(OVR, null, 2)); fs.renameSync(tmp, CONFIG_FILE); }
const env = (k, d = "") => (OVR[k] != null && OVR[k] !== "" ? OVR[k] : process.env[k] == null || process.env[k] === "" ? d : process.env[k]);
const CFG = {
  port: +env("PORT", 8787),
  host: env("HOST", "0.0.0.0"),
  statsMs: +env("STATS_SECONDS", 3) * 1000,
  scanMs: +env("SCAN_MS", 6000),
  marketMs: +env("MARKET_SECONDS", 5) * 1000,
  liveLaunchMin: +env("LIVE_LAUNCH_MINUTES", 20),
  threatConcurrency: Math.max(1, +env("THREAT_CONCURRENCY", 1)),
  autoScanMinLiq: +env("AUTO_SCAN_MIN_LIQ_USD", 0),
  tzOffset: +env("DAILY_TZ_OFFSET", 7),
};
const SITE = () => ({
  PROJECT_NAME: env("PROJECT_NAME", "HEXWATCH · ELYSIUM"),
  BRAND_NAME: env("BRAND_NAME", "HEXWATCH"),
  WALLETCONNECT_PROJECT_ID: env("WALLETCONNECT_PROJECT_ID"),
  BRAND_SUB: env("BRAND_SUB", "ELYSIUM"),
  TOKEN_TICKER: env("TOKEN_TICKER", "$HXW"),
  TOKEN_CA: isAddr(env("TOKEN_CA")) ? env("TOKEN_CA") : "",
  CHAIN_NAME: CHAIN.name,
  CHAIN_ID: CHAIN.id,
  LAUNCHPAD_NAME: env("LAUNCHPAD_NAME", ""),
  LAUNCHPAD_URL: env("LAUNCHPAD_URL"),
  EXPLORER_URL: CHAIN.explorer,
  PROJECT_X: env("PROJECT_X"),
  TELEGRAM_URL: env("TELEGRAM_URL"),
  WEBSITE_URL: env("WEBSITE_URL"),
  DEV_NAME: env("DEV_NAME"),
  DEV_X: env("DEV_X"),
  DEV_WALLET: env("DEV_WALLET"),
  BURN_TX: env("BURN_TX"),
  DEV_ROLE: env("DEV_ROLE", "Founder · Builder"),
  DEV_BIO: env("DEV_BIO", "Building autonomous on-chain intelligence for Elysium."),
  SITE_URL: env("SITE_URL").replace(/\/$/, ""),
  API_BASE_URL: env("API_BASE_URL", env("SITE_URL")).replace(/\/$/, ""),
  ELIG_MAX_SCORE: +env("ELIG_MAX_SCORE", 24), ELIG_MIN_LIQ_USD: +env("ELIG_MIN_LIQ_USD", 3000), DANGER_MIN_SCORE: +env("DANGER_MIN_SCORE", 50),
});
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));

// ---------------------------------------------------------------- swap test
const swapCache = new Map();
async function swapTestToken(tokenId, usd) {
  const k = lc(tokenId) + ":" + usd, c = swapCache.get(k);
  if (c && Date.now() - c.at < 120000) return c.data;
  const pools = scanner.tokenMarket(tokenId).pools.filter((p) => p.quoteUsd).slice(0, 3);
  const results = [];
  for (const p of pools) {
    try { results.push(await swaptest.roundTrip(p, usd, p.quoteUsd)); }
    catch (e) { results.push({ pool: p.id, venue: p.venue, quote: p.quoteSym, error: String(e.message || e).slice(0, 160) }); }
  }
  const ok = results.filter((r) => !r.error).sort((a, b) => a.lossPct - b.lossPct);
  const data = { token: lc(tokenId), usd, at: new Date().toISOString(), best: ok[0] || null, results };
  swapCache.set(k, { at: Date.now(), data });
  if (swapCache.size > 500) swapCache.delete(swapCache.keys().next().value);
  return data;
}

// ---------------------------------------------------------------- events, SSE, daily
const stats = { block: null, gasGwei: null, tps: null, bps: null, updatedAt: null };
const feed = [];
const marketHist = []; // volume over the last 5 min, sampled every MARKET_SECONDS (histogram on the page)
const clients = new Set();
let evSeq = 0;
function broadcast(event, data) { const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const res of clients) res.write(msg); }
function pushEvent(type, data) {
  const ev = { id: ++evSeq, type, t: new Date().toISOString(), ...data };
  feed.unshift(ev); if (feed.length > 500) feed.pop();
  countDaily(ev); broadcast("event", ev);
  try { watch && watch.onEvent(ev); } catch (_) {}
  return ev;
}
const within = (ms) => feed.filter((e) => Date.now() - Date.parse(e.t) < ms);
let daily = null;
const dayKey = () => new Date(Date.now() + CFG.tzOffset * 3600e3).toISOString().slice(0, 10);
function ensureDay() { const k = dayKey(); if (!daily || daily.day !== k) daily = { day: k, since: new Date().toISOString(), launches: 0, byPad: {}, pools: 0, migrations: 0, whales: 0, whaleUsd: 0, threats: 0, hours: Array(24).fill(0) }; }
function countDaily(ev) {
  ensureDay();
  daily.hours[new Date(Date.now() + CFG.tzOffset * 3600e3).getUTCHours()]++;
  if (ev.type === "launch") { daily.launches++; daily.byPad[ev.padName || ev.pad] = (daily.byPad[ev.padName || ev.pad] || 0) + 1; }
  if (ev.type === "pool") daily.pools++;
  if (ev.type === "migrate") daily.migrations++;
  if (ev.type === "whale") { daily.whales++; daily.whaleUsd += ev.usd || 0; }
  if (ev.type === "threat") daily.threats++;
}

// ---------------------------------------------------------------- threat queue
const threat = createThreat({ scanner, registry, swapTestToken, official: { get ca() { return SITE().TOKEN_CA; }, get ticker() { return SITE().TOKEN_TICKER; }, get name() { return SITE().PROJECT_NAME; } } });
const queue = []; const queued = new Set(); let running = 0;
function enqueue(a, front = false) {
  a = lc(a);
  if (!isAddr(a) || queued.has(a) || threat.cached(a)) return;
  queued.add(a); front ? queue.unshift(a) : queue.push(a);
  if (queue.length > 300) queued.delete(queue.pop());
  pump();
}
const summary = (r) => ({ token: r.token, symbol: r.symbol, launchpad: r.launchpad, launchpadName: r.launchpadName, score: r.score, level: r.level, top: r.signals[0] ? r.signals[0].label : null, signals: r.signals.map((s) => s.label) });
function pump() {
  while (running < CFG.threatConcurrency && queue.length) {
    const a = queue.shift(); running++;
    threat.scan(a).then((r) => {
      broadcast("scan", summary(r));
      try { watch.onScan(summary(r)); } catch (_) {}
      if (r.score >= 50) pushEvent("threat", { ...summary(r), evidence: r.signals[0] && r.signals[0].evidence });
    }).catch((e) => console.warn("threat scan", a, e.message)).finally(() => { running--; queued.delete(a); pump(); });
  }
}

// ---------------------------------------------------------------- scanner → events
scanner.on("launch", ({ token: t, pool: p, live }) => {
  const age = Date.now() - Date.parse(t.created || 0);
  if (live && age < CFG.liveLaunchMin * 60000) {
    pushEvent("launch", { token: t.id, sym: t.sym, name: t.name, pad: t.pad, padName: t.padName, padCode: t.padCode, labelled: t.labelled, venue: p.venue, quote: p.quoteSym, hook: p.hook || null, block: t.block, created: t.created, deployer: t.deployer || null, tx: t.tx || null, devBuy: t.devBuy });
    enqueue(t.id, true);
  } else if (scanner.S.seq - t.seq < 30) enqueue(t.id); // backfill: scan only the newest few
});
scanner.on("pool", ({ token: t, pool: p, migrate, live }) => {
  if (!live || scanner.isQuote(t.id)) return;
  pushEvent(migrate ? "migrate" : "pool", { token: t.id, sym: t.sym, pad: p.pad, padName: p.padName, fromPad: t.padName, venue: p.venue, quote: p.quoteSym, pool: p.id });
  if (migrate) enqueue(t.id);
});
scanner.on("whale", (w) => pushEvent("whale", w));
// a token whose name could not be read at launch (RPC busy) got its real ticker later: tell open pages
scanner.on("meta", (m) => { for (const e of feed) if (e.token === m.token && (!e.sym || e.sym.includes("…"))) e.sym = m.sym; broadcast("meta", m); });
// every swap, batched: the UI animates them (pulses on the launch graph, the trade tape)
let tickBuf = []; const swapTimes = [];
scanner.on("swap", (x) => { if (tickBuf.length < 80) tickBuf.push(x); swapTimes.push(Date.now()); });
setInterval(() => { if (tickBuf.length) { broadcast("ticks", tickBuf); tickBuf = []; } while (swapTimes.length && Date.now() - swapTimes[0] > 60000) swapTimes.shift(); }, 1500).unref();

// ---------------------------------------------------------------- network stats
let lastBlk = null;
async function pollStats() {
  try {
    const [bn, gp, blk] = await Promise.all([R.rpc("eth_blockNumber", []), R.rpc("eth_gasPrice", []).catch(() => null), R.rpc("eth_getBlockByNumber", ["latest", false]).catch(() => null)]);
    const b = parseInt(bn, 16), now = Date.now();
    if (lastBlk && b > lastBlk.b) { const bps = (b - lastBlk.b) / ((now - lastBlk.t) / 1000); stats.bps = stats.bps ? stats.bps * 0.7 + bps * 0.3 : bps; }
    lastBlk = { b, t: now };
    const txs = blk && Array.isArray(blk.transactions) ? blk.transactions.length : null;
    if (txs != null && stats.bps) { const tps = txs * stats.bps; stats.tps = stats.tps ? stats.tps * 0.8 + tps * 0.2 : tps; }
    Object.assign(stats, { block: b, gasGwei: gp ? parseInt(gp, 16) / 1e9 : stats.gasGwei, updatedAt: new Date().toISOString(), error: null });
    broadcast("stats", publicStats());
  } catch (e) { stats.error = String(e.message || e); }
}
const publicStats = () => { const s = scanner.status(); return { block: stats.block, gasGwei: stats.gasGwei, tps: stats.tps ? Math.round(stats.tps) : null, bps: stats.bps ? +stats.bps.toFixed(1) : null, hypeUsd: s.hypeUsd, swapsPerMin: swapTimes.length, updatedAt: stats.updatedAt, scanner: { cursor: s.cursor, lag: s.lag, pools: s.pools, tokens: s.tokens, backfilling: s.backfilling, lastError: s.lastError } }; };

// ---------------------------------------------------------------- read models
// verdict: "elig" = scanned clean enough to look at (low score, real liquidity, sells work); "danger" = high score or sells blocked
const VERDICT = { eligMax: +env("ELIG_MAX_SCORE", 24), eligLiq: +env("ELIG_MIN_LIQ_USD", 3000), danger: +env("DANGER_MIN_SCORE", 50) };
function verdictOf(card) {
  const th = card.threat; if (!th) return null;
  const blocked = (th.signals || []).includes("SELL BLOCKED");
  if (blocked || th.score >= VERDICT.danger) return "danger";
  if (th.score <= VERDICT.eligMax && (card.liqUsd || 0) >= VERDICT.eligLiq) return "elig";
  return null;
}
function tokenCard(t) {
  const r = threat.cached(t.id);
  const card = { ...scanner.tokenRecord(t), graduated: !!t.migrated, threat: r ? summary(r) : null };
  card.verdict = verdictOf(card);
  return card;
}
const recentTokens = (n = 60, pad) => scanner.tokens().filter((t) => (t.genesis || t.pad !== "dex") && (!pad || pad === "all" || t.pad === pad)).sort((a, b) => b.seq - a.seq).slice(0, n).map(tokenCard);
function topTokens(n = 30, by = "vol24hUsd") { return scanner.tokens().map(tokenCard).filter((t) => !scanner.isQuote(t.token)).sort((a, b) => (b[by] || 0) - (a[by] || 0)).slice(0, n); }
function liveStats(windowSec = 300) {
  const ws = Math.min(Math.max(+windowSec || 300, 10), 3600), f = within(ws * 1000), c = (t) => f.filter((e) => e.type === t);
  const byPad = {}; for (const e of c("launch")) byPad[e.padName || e.pad] = (byPad[e.padName || e.pad] || 0) + 1;
  return { window_seconds: ws, network: publicStats(), market: scanner.market(), token_launches: c("launch").length, launches_by_launchpad: byPad, new_pools: c("pool").length, migrations: c("migrate").length, whale_trades: c("whale").length, whale_usd: c("whale").reduce((s, e) => s + (e.usd || 0), 0), threat_flags: c("threat").length, note: "Event counts cover the time this server has been watching. Volume is read from on-chain swaps since the server started (plus its backfill window)." };
}
function launchpadsView() {
  const reg = registry.forWeb(), f5 = within(300000), f60 = within(3600e3), all = scanner.tokens(), mk = scanner.market();
  const vol = new Map(mk.launchpads.map((x) => [x.pad, x]));
  const pads = reg.launchpads.map((p) => {
    const toks = all.filter((t) => t.pad === p.id), v = vol.get(p.id) || {};
    return { ...p, launches5m: f5.filter((e) => e.type === "launch" && e.pad === p.id).length, launches1h: f60.filter((e) => e.type === "launch" && e.pad === p.id).length, tracked: toks.length, vol24hUsd: v.vol24hUsd || 0, vol5mUsd: v.vol5mUsd || 0, pools: v.pools || 0, flagged: toks.filter((t) => { const r = threat.cached(t.id); return r && r.score >= 50; }).length };
  }).sort((a, b) => b.vol24hUsd - a.vol24hUsd || b.tracked - a.tracked);
  return { chain: reg.chain, launchpads: pads, scanner: scanner.status() };
}
async function genesis(ca) {
  const a = lc(ca), t = scanner.get(a), mk = scanner.tokenMarket(a), prev = threat.cached(a);
  // a scan made before the first swap could not judge depth: redo it once liquidity is known
  const stale = !!(prev && mk.liqUsd && prev.notEvaluated.some((x) => /no swap seen|no pool/i.test(x)));
  const scan = await threat.scan(a, { force: stale });
  return { token: a, launch: t ? tokenCard(t) : null, market: { priceUsd: mk.priceUsd, mcUsd: mk.mcUsd, liqUsd: mk.liqUsd, vol24hUsd: mk.vol24hUsd, trades: mk.trades, chg24: mk.chg24 }, pools: mk.pools.slice(0, 6), threat: scan, explorer: `${CHAIN.explorer}/token/${a}`, launchpadUrl: t ? registry.tokenLink(t.pad, a) : null };
}
const T_TRANSFER = R.keccak256("Transfer(address,address,uint256)");
const METHODS = { "0xa9059cbb": "transfer", "0x095ea7b3": "approve", "0x23b872dd": "transferFrom", "0x3593564c": "execute (Universal Router)", "0x24856bc3": "execute (Universal Router)", "0x7ff36ab5": "swapExactETHForTokens", "0x18cbafe5": "swapExactTokensForETH", "0x38ed1739": "swapExactTokensForTokens", "0x414bf389": "exactInputSingle", "0x04e45aaf": "exactInputSingle", "0xd0e30db0": "deposit (wrap HYPE)", "0x2e1a7d4d": "withdraw (unwrap HYPE)", "0x60806040": "contract creation" };
async function decodeTx(hash) {
  const [tx, rc] = await Promise.all([R.rpc("eth_getTransactionByHash", [hash]), R.rpc("eth_getTransactionReceipt", [hash])]);
  if (!tx) { const e = new Error("transaction not found on Elysium"); e.code = 404; throw e; }
  const transfers = [];
  for (const lg of (rc && rc.logs) || []) if (lg.topics[0] === T_TRANSFER && lg.topics.length === 3) transfers.push({ token: lc(lg.address), from: "0x" + lg.topics[1].slice(-40), to: "0x" + lg.topics[2].slice(-40), raw: BigInt(lg.data && lg.data !== "0x" ? lg.data : "0x0") });
  const metas = new Map();
  for (const t of [...new Set(transfers.map((x) => x.token))].slice(0, 6)) { try { metas.set(t, await scanner.erc20Meta(t)); } catch (_) {} }
  const sel = String(tx.input || "0x").slice(0, 10), gasUsed = rc ? parseInt(rc.gasUsed, 16) : null, price = rc && rc.effectiveGasPrice ? parseInt(rc.effectiveGasPrice, 16) : parseInt(tx.gasPrice || "0x0", 16);
  const pad = tx.to ? registry.PADS.find((p) => p.launchers.includes(lc(tx.to)) || p.hooks.some((h) => h.hook === lc(tx.to))) : null;
  return {
    hash, block: tx.blockNumber ? parseInt(tx.blockNumber, 16) : null, status: rc ? (rc.status === "0x1" ? "success" : "reverted") : "pending",
    from: lc(tx.from), to: tx.to ? lc(tx.to) : null, created: rc && rc.contractAddress ? lc(rc.contractAddress) : null,
    valueHype: Number(BigInt(tx.value || "0x0")) / 1e18, method: METHODS[sel] || (tx.to ? `unknown (${sel})` : "contract creation"),
    gasUsed, feeHype: gasUsed && price ? (gasUsed * price) / 1e18 : null, logs: rc ? rc.logs.length : 0, toLaunchpad: pad ? pad.name : null,
    transfers: transfers.slice(0, 12).map((x) => { const m = metas.get(x.token) || {}; const d = m.decimals == null ? 18 : m.decimals; const t = scanner.get(x.token); return { token: x.token, symbol: m.symbol || null, from: lc(x.from), to: lc(x.to), amount: Number(x.raw) / 10 ** d, launchpad: t ? t.padName : null }; }),
    explorer: `${CHAIN.explorer}/tx/${hash}`,
  };
}
function dailyReport() {
  ensureDay();
  const scans = threat.recent().filter((r) => Date.parse(r.scannedAt) > Date.parse(daily.since));
  const off = CFG.tzOffset * 3600e3, dayStart = Math.floor((Date.now() + off) / 86400e3) * 86400e3 - off;
  const born = scanner.tokens().filter((t) => (t.genesis || t.pad !== "dex") && !scanner.isQuote(t.id) && Date.parse(t.created || 0) >= dayStart);
  const byPad = {}, hours = Array(24).fill(0);
  for (const t of born) { byPad[t.padName || t.pad] = (byPad[t.padName || t.pad] || 0) + 1; hours[new Date(Date.parse(t.created) + off).getUTCHours()]++; }
  const first = born.reduce((m, t) => Math.min(m, Date.parse(t.created)), Date.now());
  const seenSince = new Date(Math.min(Date.parse(daily.since), first)).toISOString();
  return { ...daily, since: seenSince, launches: Math.max(daily.launches, born.length), byPad: born.length >= daily.launches ? byPad : daily.byPad, hours: born.length >= daily.launches ? hours : daily.hours, market: scanner.market(), flagged: scans.filter((r) => r.score >= 50).length, scanned: scans.length, topTokens: topTokens(5).map((t) => ({ sym: t.sym, token: t.token, padName: t.padName, vol24hUsd: t.vol24hUsd, mcUsd: t.mcUsd })), note: "Counts cover the time this server has been watching today." };
}

// ---- Trust panel: dev wallet + burned supply, read live from the token contract ----
const DEAD = ["0x000000000000000000000000000000000000dead", "0x0000000000000000000000000000000000000000"];
let trustCache = { at: 0, data: null, key: "" };
async function trustInfo() {
  const s = SITE(), ca = isAddr(s.TOKEN_CA) ? lc(s.TOKEN_CA) : null, dev = isAddr(s.DEV_WALLET) ? lc(s.DEV_WALLET) : null;
  const key = `${ca}|${dev}|${s.BURN_TX}`;
  if (!ca) return { active: false };
  if (trustCache.data && trustCache.key === key && Date.now() - trustCache.at < 60e3) return trustCache.data;
  const call = (data) => R.rpc("eth_call", [{ to: ca, data }, "latest"]);
  const bal = (x) => call("0x70a08231" + x.slice(2).padStart(64, "0")).then((r) => BigInt(r && r !== "0x" ? r : "0x0"));
  const [decRaw, supRaw] = await Promise.all([call("0x313ce567").catch(() => "0x12"), call("0x18160ddd")]);
  const unit = 10n ** BigInt(Number(BigInt(decRaw || "0x12"))), supply = BigInt(supRaw || "0x0");
  const burnedRaw = (await Promise.all(DEAD.map(bal))).reduce((x, y) => x + y, 0n);
  const devRaw = dev ? await bal(dev) : null;
  const whole = (v) => Number(v / unit) + Number(v % unit) / Number(unit);
  const pct = (v) => (supply > 0n ? Number((v * 1000000n) / supply) / 10000 : 0);
  const tx = /^0x[0-9a-fA-F]{64}$/.test(String(s.BURN_TX || "").trim()) ? String(s.BURN_TX).trim() : null;
  const data = { active: true, token: ca, supply: whole(supply), burned: whole(burnedRaw), burned_pct: pct(burnedRaw), dev_wallet: dev, dev_balance: devRaw === null ? null : whole(devRaw), dev_pct: devRaw === null ? null : pct(devRaw), burn_tx: tx, explorer: s.EXPLORER_URL, checked_at: new Date().toISOString() };
  trustCache = { at: Date.now(), data, key };
  return data;
}
function projectInfo() {
  const s = SITE(), ca = isAddr(s.TOKEN_CA) ? s.TOKEN_CA : null, mk = ca ? scanner.tokenMarket(ca) : null;
  return { project: s.PROJECT_NAME, ticker: s.TOKEN_TICKER, status: ca ? "live" : "pre-launch", contract_address: ca, chain: s.CHAIN_NAME, chain_id: s.CHAIN_ID, launchpad: s.LAUNCHPAD_NAME || null, launchpad_url: s.LAUNCHPAD_URL || null, explorer_url: ca ? `${s.EXPLORER_URL}/token/${ca}` : null, market: mk && mk.best ? { priceUsd: mk.priceUsd, mcUsd: mk.mcUsd, liqUsd: mk.liqUsd } : null, trust: trustCache.data && trustCache.data.active ? trustCache.data : null, project_x: s.PROJECT_X ? "@" + s.PROJECT_X.replace(/^@/, "") : null, developer: { name: s.DEV_NAME || null, x: s.DEV_X ? "@" + s.DEV_X.replace(/^@/, "") : null, role: s.DEV_ROLE || null }, telegram: s.TELEGRAM_URL || null, website: s.WEBSITE_URL || null };
}
function contextPack() {
  return { source: SITE().PROJECT_NAME, kind: "live snapshot", generated_at: new Date().toISOString(), network: { chain: CHAIN.name, chain_id: CHAIN.id, ...publicStats() }, stats_5m: liveStats(300), latest_geneses: recentTokens(12).map((t) => ({ token: t.sym, contract: t.token, launchpad: t.padName, created: t.created, mc_usd: t.mcUsd, threat_score: t.threat ? t.threat.score : null, threat_level: t.threat ? t.threat.level : "not scanned yet", signals: t.threat ? t.threat.signals : [] })), top_tokens_24h: topTokens(10).map((t) => ({ token: t.sym, contract: t.token, launchpad: t.padName, vol24h_usd: t.vol24hUsd, mc_usd: t.mcUsd })), launchpads: launchpadsView().launchpads.filter((p) => p.tracked || p.vol24hUsd).map((p) => ({ launchpad: p.name, labelled: p.labelled, launches_1h: p.launches1h, tracked: p.tracked, vol24h_usd: p.vol24hUsd })), official_project: projectInfo() };
}

// ---------------------------------------------------------------- AI tools
const findToken = (i) => {
  let a = isAddr(i.ca) ? lc(i.ca) : null;
  if (!a && i.symbol) { const s = lc(String(i.symbol).replace("$", "")); const t = scanner.tokens().filter((x) => lc(x.sym) === s).map(tokenCard).sort((x, y) => (y.liqUsd || 0) - (x.liqUsd || 0))[0]; a = t && t.token; }
  if (!a) { const t = recentTokens(1)[0]; a = t && t.token; }
  if (!a) throw new Error("no token found");
  return a;
};
const AI_TOOLS = [
  { name: "get_live_stats", description: "Live Elysium telemetry over a window (seconds, 10-3600): block, gas, tx/s, HYPE price, token launches per launchpad, new pools, migrations, whale trades, threat flags, on-chain volume and liquidity totals.", input_schema: { type: "object", properties: { window_seconds: { type: "integer" } } }, run: (i) => liveStats(i.window_seconds) },
  { name: "get_recent_events", description: "Latest events: launch, pool, migrate, whale, threat.", input_schema: { type: "object", properties: { type: { type: "string", enum: ["any", "launch", "pool", "migrate", "whale", "threat"] }, limit: { type: "integer" } } }, run: (i) => feed.filter((e) => !i.type || i.type === "any" || e.type === i.type).slice(0, Math.min(20, i.limit || 8)) },
  { name: "get_token", description: "Launch record + live market (price, market cap, liquidity, volume, pools) for one token. Pass ca or symbol; omit both for the newest launch.", input_schema: { type: "object", properties: { ca: { type: "string" }, symbol: { type: "string" } } }, run: (i) => { const a = findToken(i), t = scanner.get(a), mk = scanner.tokenMarket(a); return { token: a, launch: t ? tokenCard(t) : null, market: { priceUsd: mk.priceUsd, mcUsd: mk.mcUsd, liqUsd: mk.liqUsd, vol24hUsd: mk.vol24hUsd }, pools: mk.pools.slice(0, 3).map((p) => ({ venue: p.venue, launchpad: p.padName, pair: `${p.sym}/${p.quoteSym}`, liqUsd: p.liqUsd, vol24hUsd: p.vol24hUsd, hook: p.hook })) }; } },
  { name: "get_top_tokens", description: "Top Elysium tokens right now by 24h on-chain volume (or by market cap / 5-minute volume), optionally for one launchpad key.", input_schema: { type: "object", properties: { by: { type: "string", enum: ["vol24hUsd", "mcUsd", "vol5mUsd", "liqUsd"] }, launchpad: { type: "string" }, limit: { type: "integer" } } }, run: (i) => topTokens(80, i.by || "vol24hUsd").filter((t) => !i.launchpad || t.pad === i.launchpad).slice(0, Math.min(15, i.limit || 8)).map((t) => ({ sym: t.sym, token: t.token, launchpad: t.padName, mcUsd: t.mcUsd, liqUsd: t.liqUsd, vol24hUsd: t.vol24hUsd, vol5mUsd: t.vol5mUsd, threat: t.threat && t.threat.level })) },
  { name: "scan_token_risk", description: "Heuristic threat scan of a token (creator concentration/exit, top-10 concentration, bundled genesis, serial launcher, ticker impersonation, swap test / sell blocked, hook tax, unlabelled hook, thin exit, inflated volume). Pass ca, or highest=true for the riskiest recent token (optionally for one launchpad key).", input_schema: { type: "object", properties: { ca: { type: "string" }, highest: { type: "boolean" }, launchpad: { type: "string" } } }, run: async (i) => { if (isAddr(i.ca)) return threat.scan(i.ca); const pool = threat.recent().filter((r) => !i.launchpad || r.launchpad === i.launchpad); if (i.highest || !pool.length) { const top = pool.sort((a, b) => b.score - a.score)[0]; if (top) return top; } const t = recentTokens(1)[0]; if (!t) throw new Error("no token scanned yet"); return threat.scan(t.token); } },
  { name: "get_launchpads", description: "Every Elysium launchpad Hexwatch watches (labelled ones and auto-discovered hooks) with launches in 5 min / 1 h, tokens tracked, 24h volume and flagged tokens.", input_schema: { type: "object", properties: {} }, run: () => launchpadsView().launchpads.map((p) => ({ id: p.id, name: p.name, labelled: p.labelled, model: p.model, launches5m: p.launches5m, launches1h: p.launches1h, tracked: p.tracked, vol24hUsd: p.vol24hUsd, flagged: p.flagged })) },
  { name: "decode_tx", description: "Decode an Elysium transaction hash: method, status, fee in HYPE, token transfers, launchpad called.", input_schema: { type: "object", properties: { hash: { type: "string" } }, required: ["hash"] }, run: (i) => decodeTx(lc(i.hash)) },
  { name: "get_project_info", description: "Official info about this project's own token and team: ticker, contract address or pre-launch status, links, developer.", input_schema: { type: "object", properties: {} }, run: () => projectInfo() },
];
const ai = createAI(AI_TOOLS);
const holder = createHolder({ env, site: SITE });
const watch = createWatch({ env, rpc: R.rpc, keccak256: R.keccak256, launchpads: scanner, threat, holder, site: SITE });
const cluster = createCluster({ env, rpc: R.rpc, threat });

// ---------------------------------------------------------------- HTTP
const PUB = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
let INDEX = null;
const escAttr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function metaTags() {
  const S = SITE(), title = env("SITE_TITLE", `${S.BRAND_NAME} / ${S.BRAND_SUB}`);
  const desc = env("SITE_DESCRIPTION", `Live observatory for ${CHAIN.name} (chain ${CHAIN.id}): launches across every launchpad, on-chain market data, threat signals and an AI agent.`);
  let img = env("OG_IMAGE", "/og.jpg"); if (img.startsWith("/") && S.SITE_URL) img = S.SITE_URL + img;
  const xHandle = (S.PROJECT_X.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]+)/) || [])[1];
  const t = [`<title>${escAttr(title)}</title>`, `<meta name="description" content="${escAttr(desc)}">`,
    `<meta property="og:type" content="website">`, `<meta property="og:title" content="${escAttr(title)}">`, `<meta property="og:description" content="${escAttr(desc)}">`, `<meta property="og:image" content="${escAttr(img)}">`,
    `<meta name="twitter:card" content="summary_large_image">`, `<meta name="twitter:title" content="${escAttr(title)}">`, `<meta name="twitter:description" content="${escAttr(desc)}">`, `<meta name="twitter:image" content="${escAttr(img)}">`,
    `<meta name="theme-color" content="${escAttr(env("THEME_COLOR", "#0b0e12"))}">`];
  if (S.SITE_URL) t.push(`<meta property="og:url" content="${escAttr(S.SITE_URL)}">`, `<link rel="canonical" href="${escAttr(S.SITE_URL)}">`);
  if (xHandle) t.push(`<meta name="twitter:site" content="@${escAttr(xHandle)}">`);
  return t.join("\n");
}
function renderIndex() {
  if (!INDEX || process.env.NODE_ENV !== "production") INDEX = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
  const S = SITE();
  const boot = `window.HEXWATCH_ENV=${JSON.stringify({ ...S, AI_ENABLED: ai.enabled() })};`;
  return INDEX.replace("<!--HEXWATCH_META-->", metaTags())
    .replace(/<!--BRAND_NAME-->[^<]*<!--\/BRAND_NAME-->/g, escAttr(S.BRAND_NAME)).replace(/<!--BRAND_SUB-->[^<]*<!--\/BRAND_SUB-->/g, escAttr(S.BRAND_SUB))
    .replace("/*HEXWATCH_BOOT*/", boot.replace(/</g, "\\u003c"));
}
function send(res, code, body, type = "application/json; charset=utf-8") { res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*", "cache-control": "no-store" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); }
const json = (res, p) => Promise.resolve(p).then((d) => send(res, 200, d)).catch((e) => send(res, e.code === 404 ? 404 : 502, { error: String(e.message || e) }));
function readBody(req, max = 8000) { return new Promise((ok, no) => { let s = ""; req.on("data", (c) => { s += c; if (s.length > max) { no(new Error("body too large")); req.destroy(); } }); req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch (e) { no(e); } }); }); }
const HEAVY_PER_MIN = +env("HEAVY_PER_IP_PER_MINUTE", 20), heavyHits = new Map();
function heavyLimited(ip) { const now = Date.now(), arr = (heavyHits.get(ip) || []).filter((t) => now - t < 60000); if (arr.length >= HEAVY_PER_MIN) return true; arr.push(now); heavyHits.set(ip, arr); if (heavyHits.size > 5000) heavyHits.delete(heavyHits.keys().next().value); return false; }
const clientIp = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();

function routeScan(req, res, u, p, tail) {
  if (p.startsWith("/api/genesis/")) { if (!isAddr(tail)) return send(res, 400, { error: "send a 0x contract address" }); return json(res, genesis(tail)); }
  if (p.startsWith("/api/threat/")) { if (!isAddr(tail)) return send(res, 400, { error: "send a 0x contract address" }); return json(res, threat.scan(tail, { force: u.searchParams.get("fresh") === "1" })); }
  if (p.startsWith("/api/tx/")) { if (!/^0x[0-9a-fA-F]{64}$/.test(tail)) return send(res, 400, { error: "send a 0x transaction hash (64 hex characters)" }); return json(res, decodeTx(lc(tail))); }
  if (p.startsWith("/api/cluster/")) { if (!isAddr(tail)) return send(res, 400, { error: "send a 0x contract address" }); return json(res, cluster.map(lc(tail)).catch((e) => { throw new Error(/fetch failed|timeout|aborted|ENOTFOUND|ECONN/i.test(String(e.message || e)) ? "the Elysium explorer API did not answer, so the holder list could not be read. Try again in a minute." : String(e.message || e)); })); }
  if (p.startsWith("/api/swaptest/")) { if (!isAddr(tail)) return send(res, 400, { error: "bad address" }); return json(res, swapTestToken(tail, Math.min(1e5, Math.max(1, +u.searchParams.get("usd") || 50)))); }
  send(res, 404, { error: "not found" });
}
function watchRoute(req, res, u, p) {
  holder.resolve(req).then(async (h) => {
    if (!h || !h.tier) return send(res, 401, { error: "Watchlist alerts are a Holder Pass perk. Verify your holdings first.", holderOnly: true });
    if (p === "/api/watch" && req.method === "GET") return send(res, 200, watch.view(h.address, h));
    if (p === "/api/watch" && req.method === "POST") { const b = await readBody(req); const r = watch.setItems(h.address, h, b.items); return send(res, r.error ? 400 : 200, r); }
    if (p === "/api/watch/telegram" && req.method === "POST") { const r = watch.telegramLink(h.address); return send(res, r.error ? 400 : 200, r); }
    if (p === "/api/watch/telegram/unlink" && req.method === "POST") return send(res, 200, watch.telegramUnlink(h.address));
    send(res, 404, { error: "not found" });
  }).catch((e) => send(res, 400, { error: String(e.message || e) }));
}
function holderRoute(req, res, u, p) {
  if (p === "/api/holder/info") return send(res, 200, holder.info());
  if (p === "/api/holder/challenge") { const r = holder.challenge(u.searchParams.get("address")); return send(res, r.error ? 400 : 200, r); }
  if (p === "/api/holder/verify" && req.method === "POST") { readBody(req).then((b) => holder.verify(b)).then((r) => send(res, r.status, r.body)).catch((e) => send(res, 400, { error: String(e.message || e) })); return; }
  if (p === "/api/holder/me") { holder.resolve(req).then((h) => send(res, 200, h ? { holder: true, ...h } : { holder: false })).catch(() => send(res, 200, { holder: false })); return; }
  send(res, 404, { error: "not found" });
}
// ---- /admin: change token CA, links and brand while the server keeps running
const adminFails = new Map();
function adminConfig(req, res) {
  const want = env("ADMIN_TOKEN"), ip = clientIp(req), f = adminFails.get(ip) || { n: 0, t: 0 };
  if (!want || want.length < 12) return send(res, 403, { error: "admin is off: set ADMIN_TOKEN (at least 12 characters) in Railway Variables first" });
  if (f.n >= 5 && Date.now() - f.t < 10 * 60e3) return send(res, 429, { error: "too many wrong tokens, wait 10 minutes" });
  const got = String(req.headers["x-admin-token"] || ""), a = Buffer.from(got), b = Buffer.from(want);
  if (a.length !== b.length || !require("crypto").timingSafeEqual(a, b)) { adminFails.set(ip, { n: f.n + 1, t: Date.now() }); return send(res, 401, { error: "wrong admin token" }); }
  adminFails.delete(ip);
  const view = () => ({ keys: LIVE_KEYS, values: (() => { const S = SITE(); return Object.fromEntries(LIVE_KEYS.map((k) => [k, S[k] != null ? String(S[k]) : env(k)])); })(), saved: { ...OVR }, file: CONFIG_FILE, persistent: !!(process.env.CONFIG_FILE || process.env.WATCH_FILE) });
  if (req.method === "GET") return send(res, 200, view());
  if (req.method !== "POST") return send(res, 405, { error: "GET or POST" });
  readBody(req).then((body) => {
    const errs = [];
    for (const [k, v0] of Object.entries(body || {})) {
      if (!LIVE_KEYS.includes(k)) { errs.push(`${k} cannot be changed live`); continue; }
      const v = String(v0 ?? "").trim().slice(0, 500);
      if (k === "TOKEN_CA" && v && !isAddr(v)) { errs.push("TOKEN_CA must be 0x + 40 hex characters"); continue; }
      if (k === "DEV_WALLET" && v && !isAddr(v)) { errs.push("DEV_WALLET must be 0x + 40 hex characters"); continue; }
      if (/_URL$|^PROJECT_X$|^DEV_X$/.test(k) && v && !/^https:\/\//.test(v)) { errs.push(`${k} must start with https://`); continue; }
      if (v) OVR[k] = v; else delete OVR[k]; // empty = fall back to the Railway Variable
    }
    if (errs.length) return send(res, 400, { error: errs.join("; ") });
    try { saveOverrides(); } catch (e) { return send(res, 500, { error: "could not write " + CONFIG_FILE + ": " + e.message }); }
    broadcast("config", { ...SITE(), AI_ENABLED: ai.enabled() });
    console.log("admin: live settings changed:", Object.keys(body || {}).join(", "));
    send(res, 200, { ok: true, ...view() });
  }).catch((e) => send(res, 400, { error: String(e.message || e) }));
}

// static files: gzip for text assets (cached in memory), long cache for the hashed wallet chunks
const zlib = require("zlib"), GZ = new Map();
function serveStatic(req, res, file, ext, rel) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: "not found" });
    const hashed = /^vendor[\\/]wallet[\\/].+-[A-Z0-9]{8}\.js$/.test(rel);
    const h = { "content-type": MIME[ext], "cache-control": hashed ? "public, max-age=31536000, immutable" : rel.startsWith("vendor") ? "public, max-age=300" : "public, max-age=3600", "x-content-type-options": "nosniff" };
    if ([".js", ".css", ".svg", ".json"].includes(ext) && /\bgzip\b/.test(req.headers["accept-encoding"] || "") && buf.length > 1024) {
      let z = GZ.get(file); if (!z || z.size !== buf.length) { z = { size: buf.length, data: zlib.gzipSync(buf, { level: 9 }) }; GZ.set(file, z); }
      h["content-encoding"] = "gzip"; h.vary = "accept-encoding"; res.writeHead(200, h); return res.end(z.data);
    }
    res.writeHead(200, h); res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname, tail = decodeURIComponent(p.split("/").pop() || "");
  if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST", "access-control-allow-headers": "content-type, x-hexwatch-pass, x-admin-token" }); return res.end(); }
  if (p === "/api/health") { const s = scanner.status(); return send(res, 200, { ok: !!stats.block && !s.lastError, block: stats.block, hypeUsd: s.hypeUsd, priceSource: s.priceSource, scanner: s, ai: ai.enabled(), clients: clients.size, watch: watch.status() }); }
  if (p === "/api/config") return send(res, 200, { ...SITE(), AI_ENABLED: ai.enabled() });
  if (p === "/api/state") return send(res, 200, { stats: publicStats(), market: scanner.market(), feed: feed.slice(0, 100), marketHist, tokens: recentTokens(140), top: topTokens(20), launchpads: launchpadsView().launchpads });
  if (p === "/api/stats") return send(res, 200, liveStats(+u.searchParams.get("window") || 300));
  if (p === "/api/feed") return send(res, 200, feed.slice(0, Math.min(500, +u.searchParams.get("limit") || 100)));
  if (p === "/api/tokens") return send(res, 200, recentTokens(Math.min(300, +u.searchParams.get("limit") || 60), u.searchParams.get("pad")));
  if (p === "/api/top") return send(res, 200, topTokens(Math.min(100, +u.searchParams.get("limit") || 30), ["vol24hUsd", "mcUsd", "vol5mUsd", "liqUsd"].includes(u.searchParams.get("by")) ? u.searchParams.get("by") : "vol24hUsd"));
  if (p === "/api/market") return send(res, 200, scanner.market());
  if (p === "/api/launchpads") return send(res, 200, launchpadsView());
  if (p.startsWith("/api/token/")) { if (!isAddr(tail)) return send(res, 400, { error: "send a 0x contract address" }); const t = scanner.get(tail); return send(res, 200, { token: lc(tail), record: t ? tokenCard(t) : null, market: scanner.tokenMarket(tail), threat: threat.cached(tail) }); }
  if (p === "/api/daily") return send(res, 200, dailyReport());
  if (p === "/api/project") return send(res, 200, projectInfo());
  if (p === "/api/trust") { trustInfo().then((d) => send(res, 200, d)).catch((e) => send(res, 200, { active: false, error: String(e.message || e) })); return; }
  if (p === "/api/kit/context") return send(res, 200, contextPack());
  if (p === "/api/radar") { const pad = u.searchParams.get("pad"); return send(res, 200, threat.recent().filter((r) => !pad || pad === "all" || r.launchpad === pad).sort((a, b) => b.score - a.score).slice(0, 50).map(summary)); }
  if (p.startsWith("/api/holder/")) return holderRoute(req, res, u, p);
  if (p === "/api/watch" || p.startsWith("/api/watch/")) return watchRoute(req, res, u, p);
  const heavy = /^\/api\/(genesis|threat|tx|swaptest|cluster)\//.test(p);
  if (heavy && (req.headers["x-hexwatch-pass"] || u.searchParams.get("fresh") === "1")) {
    holder.resolve(req).then((h) => {
      if (u.searchParams.get("fresh") === "1" && !(h && h.perks.deepRescan)) return send(res, 403, { error: "Deep rescan is a Holder Pass perk.", holderOnly: true });
      if (!h && !threat.cached(tail) && heavyLimited(clientIp(req))) return send(res, 429, { error: "Too many scans, wait a minute." });
      routeScan(req, res, u, p, tail);
    }).catch((e) => send(res, 500, { error: String(e.message || e) }));
    return;
  }
  if (heavy) {
    const cached = p.startsWith("/api/cluster/") ? cluster.cached(tail) : threat.cached(tail);
    if (!cached && heavyLimited(clientIp(req))) return send(res, 429, { error: "Too many scans, wait a minute." });
    return routeScan(req, res, u, p, tail);
  }
  if (p === "/admin" || p === "/admin/") { try { return send(res, 200, fs.readFileSync(path.join(PUB, "admin.html"), "utf8"), MIME[".html"]); } catch (e) { return send(res, 404, { error: "not found" }); } }
  if (p === "/api/admin/config") return adminConfig(req, res);
  if (p === "/api/ask" && req.method === "POST") {
    readBody(req).then(async (b) => {
      const ctx = { official: { name: SITE().PROJECT_NAME }, padNames: registry.PADS.map((x) => x.name) };
      const h = await holder.resolve(req).catch(() => null);
      const r = await ai.ask({ q: b.q, history: Array.isArray(b.history) ? b.history : [], ip: clientIp(req), holder: h }, ctx);
      send(res, r.status, r.body);
    }).catch((e) => send(res, 400, { error: String(e.message || e) }));
    return;
  }
  if (p === "/api/stream") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*", "x-accel-buffering": "no" });
    res.write(`retry: 5000\n\n`); res.write(`event: stats\ndata: ${JSON.stringify(publicStats())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(`: ping\n\n`), 25000);
    req.on("close", () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  if (p === "/" || p === "/index.html") { try { return send(res, 200, renderIndex(), MIME[".html"]); } catch (e) { return send(res, 500, { error: "index missing" }); } }
  const rel = path.normalize(decodeURIComponent(p)).replace(/^([/\\.])+/, ""), file = path.join(PUB, rel), ext = path.extname(file).toLowerCase();
  if (file.startsWith(PUB + path.sep) && MIME[ext] && ext !== ".html") return serveStatic(req, res, file, ext, rel);
  send(res, 404, { error: "not found" });
});

if (require.main === module) {
  const warn = (m) => console.warn("⚠ config: " + m);
  if (!env("SITE_URL")) warn("SITE_URL kosong: link preview X/Telegram tidak akan memuat gambar. Isi dengan domain Railway kamu.");
  if (env("TOKEN_CA") && !isAddr(env("TOKEN_CA"))) warn("TOKEN_CA bukan alamat 0x + 40 hex, diabaikan.");
  if (env("TOKEN_CA") && !env("HOLDER_SECRET")) warn("HOLDER_SECRET kosong: semua Holder Pass akan batal tiap redeploy. Isi dengan string acak panjang.");
  if (/rpc\.elysium\.kinetiq\.xyz/.test(CHAIN.rpc)) warn("RPC_URL masih memakai RPC publik Kinetiq. Untuk produksi pakai endpoint privat.");
  if (!env("WATCH_FILE") && process.env.RAILWAY_ENVIRONMENT) warn("WATCH_FILE kosong: watchlist hilang tiap redeploy. Pasang Volume di /app/data lalu set WATCH_FILE=/app/data/watch.json.");
  server.listen(CFG.port, CFG.host, () => console.log(`HEXWATCH · ELYSIUM on http://${CFG.host}:${CFG.port} · rpc=${CHAIN.rpc.replace(/\/v2\/.*/, "/v2/***")} · ai=${ai.enabled() ? ai.model() : "local core"}`));
  const stop = () => { for (const c of clients) c.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  watch.start();
  pollStats(); setInterval(pollStats, CFG.statsMs);
  setTimeout(() => trustInfo().catch(() => {}), 3000); setInterval(() => trustInfo().catch(() => {}), 60000);
  setInterval(() => { const m = scanner.market(); marketHist.push(m.volume5mUsd || 0); if (marketHist.length > 48) marketHist.shift(); broadcast("market", m); }, CFG.marketMs);
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await scanner.scan(); } catch (e) { console.warn("scan:", e.message); } busy = false; };
  tick(); setInterval(tick, CFG.scanMs);
}
module.exports = { server, liveStats, launchpadsView, decodeTx, topTokens };
