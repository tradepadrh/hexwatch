// SCANNER — the whole Elysium market read straight from the chain, no indexer needed.
// One eth_getLogs per window pulls every event we care about (topic filter only, no address filter):
//   v4  Initialize (any PoolManager) → new pool, launchpad = (PoolManager, hook)      v4 Swap → price, liquidity, volume
//   v3  PoolCreated (any factory)    → new pool, launchpad = factory                 v3 Swap → price, liquidity, volume
//   v2  PairCreated                  → new pair                                       v2 Swap/Sync → reserves, volume
// A new pool whose transaction also mints the token is a LAUNCH (genesis). A new pool for a token we already know is a
// POOL, or a MIGRATION when it lands on a different venue than the token's launchpad.
// Prices come from sqrtPriceX96, depth from the pool's active liquidity: for liquidity L at price √P the pool behaves
// like a constant-product pool with a virtual quote reserve of L·√P (token is currency0) or L/√P (token is currency1).
const R = require("./rpc");
const { CHAIN, ZERO, QUOTES, POOL_MANAGERS, UNI, V3_FACTORIES, PRICE, lc } = require("./chain");
const registry = require("./registry");
const { keccak256, rpc, hexToInt, toHex, addrOf, words, toBig, signed } = R;

const T = {
  init: keccak256("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"),
  v4swap: keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"),
  v3pool: keccak256("PoolCreated(address,address,uint24,int24,address)"),
  v3swap: keccak256("Swap(address,address,int256,int256,uint160,uint128,int24)"),
  v2pair: keccak256("PairCreated(address,address,address,uint256)"),
  v2swap: keccak256("Swap(address,uint256,uint256,uint256,uint256,address)"),
  sync: keccak256("Sync(uint112,uint112)"),
  transfer: keccak256("Transfer(address,address,uint256)"),
};
const ALL_TOPICS = [T.init, T.v4swap, T.v3pool, T.v3swap, T.v2pair, T.v2swap, T.sync];
const PMS = new Set(Object.values(POOL_MANAGERS));
const Q96 = 2 ** 96;
const DAY = 864e5;

const CFG = {
  backfill: +process.env.LAUNCH_BACKFILL_BLOCKS || 36000, // ~1 hour at 100 ms blocks
  maxRange: +process.env.LOGS_MAX_RANGE || 2000,           // Kinetiq's public RPC caps eth_getLogs ranges
  maxPerTick: +process.env.SCAN_MAX_BLOCKS_PER_TICK || 40000,
  keepTokens: +process.env.LAUNCH_KEEP || 1500,
  receiptsPerTick: +process.env.SCAN_RECEIPTS_PER_TICK || 60,
  resolvePerTick: +process.env.SCAN_RESOLVE_PER_TICK || 25,
  metaPerTick: +process.env.SCAN_META_PER_TICK || 40,
  whaleUsd: +process.env.WHALE_USD || 2500,
  autoPoolManagers: process.env.AUTO_DISCOVER_POOL_MANAGERS !== "0",
};

const S = {
  seq: 0, cursor: 0, latest: 0, range: CFG.maxRange, scannedAt: null, errors: 0, lastError: null, backfilling: true,
  pools: new Map(),        // id -> pool
  tokens: new Map(),       // token address -> token record
  pendingNew: [],          // new pools waiting for their tx receipt (launch vs pool)
  unknown: new Map(),      // swaps on pools created before our window: id -> {kind, emitter, poolId, swaps}
  times: new Map(), meta: new Map(),
  hypeUsd: null, kntqHype: null, priceSource: null, priceAt: null,
  extraPMs: new Map(),     // auto-discovered PoolManagers (emitted Initialize, not in the list)
  counters: { swaps: 0, launches: 0, pools: 0, migrations: 0 },
};
const listeners = { launch: [], pool: [], whale: [], swap: [], meta: [] };
const on = (type, fn) => listeners[type].push(fn);
const emit = (type, x) => { for (const fn of listeners[type]) { try { fn(x); } catch (e) { console.warn("scanner listener", type, e.message); } } };

// ---------------------------------------------------------------- helpers
const isQuote = (a) => !!QUOTES[lc(a)];
const quoteOf = (a) => QUOTES[lc(a)] || null;
function quoteUsd(addr) {
  const q = quoteOf(addr);
  if (!q) return null;
  if (q.kind === "usd") return 1;
  if (q.kind === "hype") return S.hypeUsd;
  if (q.kind === "kntq") return S.kntqHype && S.hypeUsd ? S.kntqHype * S.hypeUsd : null;
  return q.usd || null;
}
async function getLogs(filter, from, to) {
  const out = [];
  let a = from;
  while (a <= to) {
    const b = Math.min(to, a + S.range - 1);
    try {
      out.push(...(await rpc("eth_getLogs", [{ ...filter, fromBlock: toHex(a), toBlock: toHex(b) }])));
      a = b + 1;
      if (S.range < CFG.maxRange) S.range = Math.min(CFG.maxRange, Math.ceil(S.range * 1.25));
    } catch (e) {
      const msg = String(e.message || e);
      if (S.range > 20 && /range|limit|too many|exceed|size|10000|results|timeout|query|block/i.test(msg)) { S.range = Math.max(20, Math.floor(S.range / 2)); continue; }
      throw e;
    }
  }
  return out;
}
async function blockTime(n) {
  if (S.times.has(n)) return S.times.get(n);
  const b = await rpc("eth_getBlockByNumber", [toHex(n), false]);
  const t = b ? hexToInt(b.timestamp) * 1000 : Date.now();
  S.times.set(n, t);
  if (S.times.size > 4000) S.times.delete(S.times.keys().next().value);
  return t;
}
// fast estimate from the newest known block (100 ms blocks make per-block lookups expensive)
const estTime = (n) => { const ref = S.ref; return ref ? ref.t - (ref.n - n) * CHAIN.blockMs : Date.now(); };

function decodeString(hex) {
  if (!hex || hex === "0x") return "";
  const h = hex.slice(2);
  try {
    if (h.length >= 128) { const len = parseInt(h.slice(64, 128), 16); if (len > 0 && len < 200) return Buffer.from(h.slice(128, 128 + len * 2), "hex").toString("utf8").replace(/\0/g, "").trim(); }
    return Buffer.from(h.slice(0, 64), "hex").toString("utf8").replace(/\0/g, "").trim();
  } catch (_) { return ""; }
}
// Token name/symbol/decimals/supply. One batched RPC request per token, then the explorer API as a fallback.
// Returns { ..., failed: true } when nothing could be read (rate limit, network) so callers retry later,
// and { ..., empty: true } when the contract answered but has no name or symbol.
async function explorerMeta(addr) {
  try {
    const r = await fetch(`${CHAIN.explorerApi}/api/v2/tokens/${addr}`, { signal: AbortSignal.timeout(6000), headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !(j.symbol || j.name)) return null;
    return { name: String(j.name || "").slice(0, 48), symbol: String(j.symbol || "").slice(0, 16), decimals: j.decimals != null ? +j.decimals : 18, supply: j.total_supply ? BigInt(j.total_supply) : 0n };
  } catch (_) { return null; }
}
async function erc20Meta(addr) {
  addr = lc(addr);
  if (S.meta.has(addr)) return S.meta.get(addr);
  if (addr === ZERO) return { name: "HYPE (native)", symbol: "HYPE", decimals: 18, supply: 0n };
  const sel = ["0x06fdde03", "0x95d89b41", "0x313ce567", "0x18160ddd"]; // name, symbol, decimals, totalSupply
  let res = null;
  try { res = await R.rpcBatch(sel.map((data) => ["eth_call", [{ to: addr, data }, "latest"]])); }
  catch (_) { // batch refused: fall back to single calls
    const call = (data) => rpc("eth_call", [{ to: addr, data }, "latest"]).catch(() => null);
    res = await Promise.all(sel.map(call));
  }
  const [n, s, d, ts] = res;
  let m = { name: decodeString(n).slice(0, 48), symbol: decodeString(s).slice(0, 16), decimals: d && d !== "0x" ? parseInt(d, 16) : 18, supply: ts && ts !== "0x" ? BigInt(ts) : 0n };
  if (!m.symbol && !m.name) {
    const x = await explorerMeta(addr);
    if (x) m = { ...x, decimals: d && d !== "0x" ? m.decimals : x.decimals, supply: m.supply || x.supply };
  }
  if (m.symbol || m.name) { S.meta.set(addr, m); return m; }
  if (n == null && s == null) m.failed = true; else m.empty = true;
  return m;
}
const shortAddr = (a) => a.slice(0, 6) + "…" + a.slice(-4);
function applyMeta(tok, m) {
  if (m && (m.symbol || m.name)) {
    const was = tok.symPending;
    tok.sym = m.symbol || m.name; tok.name = m.name || m.symbol || ""; tok.decimals = m.decimals; tok.supply = m.supply; tok.symPending = false;
    if (was) emit("meta", { token: tok.id, sym: tok.sym, name: tok.name });
    return true;
  }
  if (!tok.sym) tok.sym = shortAddr(tok.id);
  if (m && m.empty) { tok.metaEmpty = (tok.metaEmpty || 0) + 1; tok.symPending = tok.metaEmpty < 3; } else tok.symPending = true;
  tok.metaFails = (tok.metaFails || 0) + 1;
  tok.nextMetaAt = Date.now() + Math.min(120000, 3000 * 2 ** Math.min(6, tok.metaFails - 1));
  return false;
}
const decOf = (a) => { const q = quoteOf(a); if (q) return q.dec; const m = S.meta.get(lc(a)); return m ? m.decimals : 18; };

// ---------------------------------------------------------------- pools
function minuteKey(t) { return Math.floor(t / 60000); }
function addVolume(p, usd, t, buy) {
  if (!(usd > 0)) return;
  const k = minuteKey(t);
  p.vol.set(k, (p.vol.get(k) || 0) + usd);
  if (buy) p.buys++; else p.sells++;
  p.trades++;
}
function vol(p, ms = DAY) {
  const from = minuteKey(Date.now() - ms); let s = 0;
  for (const [k, v] of p.vol) { if (k < minuteKey(Date.now() - DAY)) p.vol.delete(k); else if (k >= from) s += v; }
  return s;
}
function newPool(x) {
  const [c0, c1] = [lc(x.c0), lc(x.c1)];
  let token, quote;
  if (isQuote(c0) && !isQuote(c1)) { token = c1; quote = c0; }
  else if (isQuote(c1) && !isQuote(c0)) { token = c0; quote = c1; }
  else if (!isQuote(c0) && !isQuote(c1)) { token = c1; quote = c0; } // token/token pair: price is relative
  else { token = c0 === ZERO || /whype/i.test((quoteOf(c0) || {}).sym) ? c1 : c0; quote = token === c0 ? c1 : c0; } // quote/quote (e.g. USDC/HYPE)
  const p = { ...x, c0, c1, token, quote, tokenIs0: token === c0, vol: new Map(), trades: 0, buys: 0, sells: 0, sqrtP: x.sqrtP || null, sqrtP0: x.sqrtP || null, liquidity: null, r0: null, r1: null, firstPrice: null, priceHist: [], lastSwap: null, quoteSym: (quoteOf(quote) || {}).sym || null };
  S.pools.set(p.id, p);
  return p;
}
// token price in quote units (human), quote depth (human), and USD views
function poolView(p) {
  const tDec = decOf(p.token), qDec = decOf(p.quote), qUsd = quoteUsd(p.quote);
  let price = null, rq = null, raised = null;
  if (p.kind === "v2") {
    if (p.r0 != null && p.r1 != null && p.r0 > 0n && p.r1 > 0n) {
      const rt = Number(p.tokenIs0 ? p.r0 : p.r1) / 10 ** tDec, rqq = Number(p.tokenIs0 ? p.r1 : p.r0) / 10 ** qDec;
      price = rqq / rt; rq = rqq;
    }
  } else if (p.sqrtP) {
    const sp = Number(p.sqrtP) / Q96;
    const raw = p.tokenIs0 ? sp * sp : 1 / (sp * sp);
    price = raw * 10 ** (tDec - qDec);
    if (p.liquidity != null) {
      const L = Number(p.liquidity);
      rq = (p.tokenIs0 ? L * sp : L / sp) / 10 ** qDec;
      if (p.sqrtP0 && p.pad !== "dex") {
        const s0 = Number(p.sqrtP0) / Q96;
        raised = Math.max(0, (p.tokenIs0 ? L * (sp - s0) : L * (1 / sp - 1 / s0)) / 10 ** qDec);
      }
    }
  }
  if (price != null && !isFinite(price)) price = null;
  const priceUsd = price != null && qUsd ? price * qUsd : null;
  const rqUsd = rq != null && qUsd ? rq * qUsd : null;
  const m = S.meta.get(p.token);
  const supply = m && m.supply ? Number(m.supply) / 10 ** tDec : null;
  const old = p.priceHist.find((h) => Date.now() - h.t <= DAY);
  return {
    price, priceUsd, quoteReserve: rq, liqUsd: rqUsd != null && rqUsd < 5e9 ? rqUsd * 2 : null, sellable5Usd: rqUsd != null ? rqUsd * (1 - Math.sqrt(0.95)) : null,
    raised, raisedUsd: raised != null && qUsd ? raised * qUsd : null, mcUsd: priceUsd != null && supply && priceUsd * supply < 1e12 ? priceUsd * supply : null,
    chg24: old && price ? (price / old.p - 1) * 100 : null, quoteUsd: qUsd,
  };
}
function notePrice(p, t) {
  const v = poolView(p);
  if (v.price == null) return;
  if (!p.priceHist.length || t - p.priceHist[p.priceHist.length - 1].t > 5 * 60000) p.priceHist.push({ t, p: v.price });
  while (p.priceHist.length && t - p.priceHist[0].t > DAY + 3600e3) p.priceHist.shift();
}

// ---------------------------------------------------------------- event handlers
function onInitialize(log) {
  const pm = lc(log.address);
  if (!PMS.has(pm)) {
    if (!CFG.autoPoolManagers) return;
    if (!S.extraPMs.has(pm)) { S.extraPMs.set(pm, { address: pm, first: hexToInt(log.blockNumber), pools: 0 }); console.log("scanner: new PoolManager seen", pm); }
    S.extraPMs.get(pm).pools++;
  }
  const d = (log.data || "0x").slice(2);
  const w = (i) => "0x" + d.slice(i * 64, i * 64 + 64);
  const feeRaw = Number(toBig(w(0)) & 0xffffffn);
  let ts = Number(toBig(w(1)) & 0xffffffn); if (ts & 0x800000) ts -= 0x1000000;
  const poolId = lc(log.topics[1]), id = pm + ":" + poolId;
  if (S.pools.has(id)) return;
  const p = newPool({ id, kind: "v4", pm, poolId, c0: addrOf(log.topics[2]), c1: addrOf(log.topics[3]), fee: feeRaw, dynamicFee: feeRaw === 0x800000, tickSpacing: ts, hook: addrOf(w(2)), sqrtP: toBig(w(3)), block: hexToInt(log.blockNumber), tx: lc(log.transactionHash) });
  S.unknown.delete(id);
  S.pendingNew.push(p.id);
}
function onV3Pool(log) {
  const w = words(log); // token0, token1, fee (topics), tickSpacing, pool (data)
  const pool = addrOf(w[4]);
  if (S.pools.has(pool)) return;
  let ts = Number(toBig(w[3]) & 0xffffffn); if (ts & 0x800000) ts -= 0x1000000;
  const p = newPool({ id: pool, kind: "v3", address: pool, factory: lc(log.address), c0: addrOf(w[0]), c1: addrOf(w[1]), fee: Number(toBig(w[2])), tickSpacing: ts, block: hexToInt(log.blockNumber), tx: lc(log.transactionHash) });
  S.unknown.delete(pool);
  S.pendingNew.push(p.id);
}
function onV2Pair(log) {
  const w = words(log); // token0, token1 (topics), pair, n
  const pair = addrOf(w[2]);
  if (S.pools.has(pair)) return;
  const p = newPool({ id: pair, kind: "v2", address: pair, factory: lc(log.address), c0: addrOf(w[0]), c1: addrOf(w[1]), fee: 3000, block: hexToInt(log.blockNumber), tx: lc(log.transactionHash) });
  S.unknown.delete(pair);
  S.pendingNew.push(p.id);
}
function swapTouched(p, t, qAmtRaw, userPaidQuote, log) {
  const qDec = decOf(p.quote), qUsd = quoteUsd(p.quote);
  const usd = qUsd ? (Number(qAmtRaw < 0n ? -qAmtRaw : qAmtRaw) / 10 ** qDec) * qUsd : null;
  addVolume(p, usd, t, userPaidQuote);
  p.lastSwap = t; S.counters.swaps++;
  notePrice(p, t);
  if (!S.backfilling && listeners.swap.length) {
    const tok = S.tokens.get(p.token);
    emit("swap", { token: p.token, sym: (tok && tok.sym) || (S.meta.get(p.token) || {}).symbol || null, pad: p.pad, side: userPaidQuote ? "buy" : "sell", usd: usd != null ? Math.round(usd) : null });
  }
  if (usd != null && usd >= CFG.whaleUsd && !S.backfilling) {
    const tok = S.tokens.get(p.token);
    emit("whale", { token: p.token, sym: (tok && tok.sym) || (S.meta.get(p.token) || {}).symbol || null, pool: p.id, pad: p.pad, padName: p.padName, side: userPaidQuote ? "buy" : "sell", usd: Math.round(usd), tx: lc(log.transactionHash) });
  }
}
function onV4Swap(log) {
  const id = lc(log.address) + ":" + lc(log.topics[1]);
  const p = S.pools.get(id);
  if (!p) { noteUnknown(id, { kind: "v4", pm: lc(log.address), poolId: lc(log.topics[1]) }); return; }
  const d = (log.data || "0x").slice(2), w = (i) => "0x" + d.slice(i * 64, i * 64 + 64);
  const a0 = signed(w(0), 128), a1 = signed(w(1), 128);
  p.sqrtP = toBig(w(2)); p.liquidity = toBig(w(3));
  if (p.dynamicFee) p.lastFee = Number(toBig(w(5)) & 0xffffffn);
  const qAmt = p.tokenIs0 ? a1 : a0; // v4: amounts are the caller's delta (negative = the caller paid in)
  swapTouched(p, estTime(hexToInt(log.blockNumber)), qAmt, qAmt < 0n, log);
}
function onV3Swap(log) {
  const id = lc(log.address), p = S.pools.get(id);
  if (!p) { noteUnknown(id, { kind: "v3", address: id }); return; }
  const d = (log.data || "0x").slice(2), w = (i) => "0x" + d.slice(i * 64, i * 64 + 64);
  const a0 = signed(w(0)), a1 = signed(w(1));
  p.sqrtP = toBig(w(2)); p.liquidity = toBig(w(3));
  const qAmt = p.tokenIs0 ? a1 : a0; // v3: amounts are the pool's delta (positive = the pool received)
  swapTouched(p, estTime(hexToInt(log.blockNumber)), qAmt, qAmt > 0n, log);
}
function onV2Swap(log) {
  const id = lc(log.address), p = S.pools.get(id);
  if (!p) { noteUnknown(id, { kind: "v2", address: id }); return; }
  const w = words(log); // sender, to (topics) + a0In, a1In, a0Out, a1Out
  const a0In = toBig(w[2]), a1In = toBig(w[3]), a0Out = toBig(w[4]), a1Out = toBig(w[5]);
  const qIn = p.tokenIs0 ? a1In : a0In, qOut = p.tokenIs0 ? a1Out : a0Out;
  swapTouched(p, estTime(hexToInt(log.blockNumber)), qIn > 0n ? qIn : qOut, qIn > 0n, log);
}
function onSync(log) {
  const p = S.pools.get(lc(log.address));
  if (!p || p.kind !== "v2") return;
  const w = words(log); p.r0 = toBig(w[0]); p.r1 = toBig(w[1]);
}
function noteUnknown(id, x) {
  const u = S.unknown.get(id) || { ...x, id, swaps: 0 };
  u.swaps++; S.unknown.set(id, u);
  if (S.unknown.size > 5000) S.unknown.delete(S.unknown.keys().next().value);
}

// ---------------------------------------------------------------- pools created before our window (resolved on demand)
async function v4KeyFromChain(pm, poolId) {
  const logs = await rpc("eth_getLogs", [{ address: pm, topics: [T.init, poolId], fromBlock: "0x0", toBlock: "latest" }]);
  return logs && logs[0] ? logs[0] : null;
}
async function resolveUnknown() {
  const todo = [...S.unknown.values()].sort((a, b) => b.swaps - a.swaps).slice(0, CFG.resolvePerTick);
  for (const u of todo) {
    S.unknown.delete(u.id);
    try {
      if (u.kind === "v4") {
        const log = await v4KeyFromChain(u.pm, u.poolId);
        if (log) { onInitialize(log); const p = S.pools.get(u.id); if (p) p.preWindow = true; }
      } else {
        const call = (sel) => rpc("eth_call", [{ to: u.address, data: sel }, "latest"]);
        const [t0, t1, fac] = await Promise.all([call("0x0dfe1681"), call("0xd21220a7"), call("0xc45a0155").catch(() => null)]);
        if (!t0 || !t1 || t0 === "0x" || t1 === "0x") continue;
        const p = newPool({ id: u.address, kind: u.kind, address: u.address, factory: fac ? addrOf(fac) : null, c0: addrOf(t0), c1: addrOf(t1), fee: 3000, block: null, tx: null, preWindow: true });
        if (u.kind === "v3") { try { p.fee = Number(toBig(await call("0xddca3f43"))); const s0 = await call("0x3850c7bd"); p.sqrtP = toBig("0x" + s0.slice(2, 66)); p.liquidity = toBig(await call("0x1a686502")); } catch (_) {} }
        else { try { const r = await call("0x0902f1ac"); p.r0 = toBig("0x" + r.slice(2, 66)); p.r1 = toBig("0x" + r.slice(66, 130)); } catch (_) {} }
        classify(p, null);
        attachToken(p, null, false);
      }
    } catch (e) { /* try again when it trades next */ }
  }
}

// ---------------------------------------------------------------- classification + launches
function classify(p, txTo) {
  const c = p.kind === "v4" ? registry.forV4(p.pm, p.hook, txTo) : p.kind === "v3" ? registry.forV3(p.factory, txTo) : { key: "dex", name: p.factory === UNI.v2Factory ? "Uniswap V2" : "V2 DEX", code: "DEX", labelled: true };
  p.pad = c.key; p.padName = c.name; p.padCode = c.code; p.labelled = c.labelled;
  p.venue = p.kind === "v4" ? (registry.PM_NAME[p.pm] || "v4") + " v4" : p.kind === "v3" ? ((V3_FACTORIES[p.factory] || {}).name || "V3") : p.padName;
}
function attachToken(p, rc, genesis) {
  const id = p.token;
  let tok = S.tokens.get(id);
  const fresh = !tok;
  if (!tok) {
    tok = { id, sym: null, name: null, decimals: 18, supply: null, pad: p.pad, padName: p.padName, padCode: p.padCode, labelled: p.labelled, block: p.block, created: null, tx: p.tx, deployer: rc ? lc(rc.from) : null, launcher: rc && rc.to ? lc(rc.to) : null, pools: new Set(), seq: ++S.seq, genesis: !!genesis, preWindow: !!p.preWindow, devBuy: null };
    S.tokens.set(id, tok);
    if (S.tokens.size > CFG.keepTokens) {
      const old = [...S.tokens.values()].filter((t) => !t.official).sort((a, b) => (a.lastActive || a.seq) - (b.lastActive || b.seq))[0];
      if (old) { S.tokens.delete(old.id); for (const pid of old.pools) S.pools.delete(pid); }
    }
  }
  tok.pools.add(p.id);
  return { tok, fresh };
}
function devBuyFrom(rc, token, deployer) {
  let got = 0n;
  for (const lg of rc.logs || []) if (lc(lg.address) === token && lg.topics[0] === T.transfer && lg.topics.length === 3 && addrOf(lg.topics[2]) === deployer && addrOf(lg.topics[1]) !== ZERO) got += toBig(lg.data);
  return got;
}
async function processNew() {
  const batch = S.pendingNew.splice(0, CFG.receiptsPerTick);
  if (S.pendingNew.length > 2000) S.pendingNew.splice(0, S.pendingNew.length - 2000);
  for (let i = 0; i < batch.length; i += 6) {
    await Promise.all(batch.slice(i, i + 6).map(async (pid) => {
      const p = S.pools.get(pid); if (!p) return;
      let rc = null;
      try { rc = p.tx ? await rpc("eth_getTransactionReceipt", [p.tx]) : null; } catch (_) {}
      classify(p, rc && rc.to);
      const minted = !!(rc && (rc.logs || []).some((lg) => lc(lg.address) === p.token && lg.topics[0] === T.transfer && lg.topics.length === 3 && lg.topics[1] === "0x" + "0".repeat(64)));
      const known = S.tokens.has(p.token);
      const { tok, fresh } = attachToken(p, rc, minted);
      if (!tok.sym || tok.symPending) { try { applyMeta(tok, await erc20Meta(p.token)); } catch (_) { applyMeta(tok, { failed: true }); } }
      try { tok.created = tok.created || new Date(p.block != null ? await blockTime(p.block) : Date.now()).toISOString(); } catch (_) { tok.created = new Date(estTime(p.block || 0)).toISOString(); }
      if (rc && fresh && minted) {
        const db = devBuyFrom(rc, p.token, lc(rc.from));
        if (db > 0n && tok.supply) tok.devBuy = { tokens: db.toString(), pct: Number((db * 1000000n) / tok.supply) / 1e4 };
      }
      if (S.backfilling && !minted && !known) tok.preWindow = true;
      if (fresh && (minted || p.pad !== "dex")) { S.counters.launches++; emit("launch", { token: tok, pool: p, live: !S.backfilling }); }
      else if (!fresh || known) {
        const migrate = tok.pad && tok.pad !== "dex" && p.pad !== tok.pad;
        if (migrate) { S.counters.migrations++; tok.migrated = { to: p.venue, pool: p.id, at: new Date().toISOString() }; }
        S.counters.pools++;
        emit("pool", { token: tok, pool: p, migrate, live: !S.backfilling });
      } else { S.counters.pools++; emit("pool", { token: tok, pool: p, migrate: false, live: !S.backfilling }); }
    }));
  }
}

// ---------------------------------------------------------------- HYPE price
async function refreshPrices() {
  const slot0Price = async (pool, base) => {
    const call = (sel) => rpc("eth_call", [{ to: pool, data: sel }, "latest"]);
    const [s0, t0, t1] = await Promise.all([call("0x3850c7bd"), call("0x0dfe1681"), call("0xd21220a7")]);
    const sp = Number(toBig("0x" + s0.slice(2, 66))) / Q96, P = sp * sp; // token1 per token0 (raw)
    const a0 = addrOf(t0), a1 = addrOf(t1), d0 = decOf(a0), d1 = decOf(a1);
    const px0in1 = P * 10 ** (d0 - d1);
    return lc(base) === a0 ? px0in1 : 1 / px0in1; // price of `base` in the other token
  };
  try {
    const hypeInUsdc = await slot0Price(PRICE.usdcWhypePool, "0xba876237b0f021a6c6d852d6c26e107997cc5e81");
    if (hypeInUsdc > 0.01 && hypeInUsdc < 1e5) { S.hypeUsd = hypeInUsdc; S.priceSource = "Elysium USDC/WHYPE pool"; S.priceAt = Date.now(); }
  } catch (e) { /* fall back below */ }
  if (!S.priceAt || Date.now() - S.priceAt > 120000) {
    try {
      const r = await fetch(PRICE.hyperliquidApi, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }), signal: AbortSignal.timeout(8000) });
      const j = await r.json(); const v = +j.HYPE;
      if (v > 0) { S.hypeUsd = v; S.priceSource = "Hyperliquid mid price"; S.priceAt = Date.now(); }
    } catch (_) { if (!S.hypeUsd && PRICE.fallbackUsd) { S.hypeUsd = PRICE.fallbackUsd; S.priceSource = "HYPE_USD setting"; } }
  }
  try { const k = await slot0Price(PRICE.kntqWhypePool, "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0"); if (k > 0) S.kntqHype = k; } catch (_) {}
}

// ---------------------------------------------------------------- main loop
async function scan() {
  const latest = hexToInt(await rpc("eth_blockNumber", []));
  S.latest = latest; S.ref = { n: latest, t: Date.now() };
  if (!S.priceAt || Date.now() - S.priceAt > 30000) await refreshPrices();
  let from = S.cursor ? S.cursor + 1 : Math.max(1, latest - CFG.backfill);
  if (from > latest) return;
  const to = Math.min(latest, from + CFG.maxPerTick - 1);
  S.lastError = null;
  try {
    const logs = await getLogs({ topics: [ALL_TOPICS] }, from, to);
    logs.sort((a, b) => hexToInt(a.blockNumber) - hexToInt(b.blockNumber) || hexToInt(a.logIndex) - hexToInt(b.logIndex));
    for (const lg of logs) {
      const t0 = lg.topics[0];
      if (t0 === T.init) onInitialize(lg);
      else if (t0 === T.v4swap) { if (PMS.has(lc(lg.address)) || S.extraPMs.has(lc(lg.address))) onV4Swap(lg); }
      else if (t0 === T.v3pool) onV3Pool(lg);
      else if (t0 === T.v3swap) onV3Swap(lg);
      else if (t0 === T.v2pair) onV2Pair(lg);
      else if (t0 === T.v2swap) onV2Swap(lg);
      else if (t0 === T.sync) onSync(lg);
    }
    S.cursor = to;
  } catch (e) { S.errors++; S.lastError = "logs: " + String(e.message || e).slice(0, 200); console.warn("scanner", S.lastError); }
  try { await processNew(); } catch (e) { S.errors++; S.lastError = "new pools: " + String(e.message || e).slice(0, 200); }
  try { await resolveUnknown(); } catch (_) {}
  // metadata for tokens still missing a symbol
  // newest first, with backoff per token; failures (rate limits) are retried until they succeed
  const now = Date.now();
  const todo = [...S.tokens.values()].filter((t) => (!t.sym || t.symPending) && (t.nextMetaAt || 0) <= now).sort((a, b) => b.seq - a.seq).slice(0, CFG.metaPerTick);
  for (let i = 0; i < todo.length; i += 8) {
    await Promise.all(todo.slice(i, i + 8).map(async (t) => { try { applyMeta(t, await erc20Meta(t.id)); } catch (_) { applyMeta(t, { failed: true }); } }));
  }
  if (S.backfilling && S.cursor >= latest - 50 && !S.pendingNew.length) { S.backfilling = false; console.log(`scanner: caught up at block ${latest} · ${S.pools.size} pools · ${S.tokens.size} tokens`); }
  S.scannedAt = new Date().toISOString();
}

// ---------------------------------------------------------------- read models
function poolCard(p) {
  const v = poolView(p), tok = S.tokens.get(p.token), m = S.meta.get(p.token) || {};
  return { id: p.id, kind: p.kind, venue: p.venue || p.kind, pad: p.pad, padName: p.padName, pm: p.pm || null, poolId: p.poolId || null, address: p.address || null, hook: p.hook || null, fee: p.fee, dynamicFee: !!p.dynamicFee, tickSpacing: p.tickSpacing, factory: p.factory || null,
    token: p.token, sym: (tok && tok.sym) || m.symbol || null, quote: p.quote, quoteSym: p.quoteSym || (S.meta.get(p.quote) || {}).symbol || "?", tokenIs0: p.tokenIs0, c0: p.c0, c1: p.c1, block: p.block, created: tok && tok.created,
    vol24hUsd: Math.round(vol(p)), vol1hUsd: Math.round(vol(p, 3600e3)), vol5mUsd: Math.round(vol(p, 300e3)), trades: p.trades, buys: p.buys, sells: p.sells, lastSwap: p.lastSwap ? new Date(p.lastSwap).toISOString() : null, ...round(v) };
}
function round(v) { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = x == null ? null : Math.abs(x) >= 100 ? Math.round(x) : +x.toPrecision(6); return o; }
function poolsOf(token) { const t = S.tokens.get(lc(token)); if (t) return [...t.pools].map((id) => S.pools.get(id)).filter(Boolean); return [...S.pools.values()].filter((p) => p.token === lc(token)); }
function tokenMarket(token) {
  const ps = poolsOf(token).map(poolCard).sort((a, b) => (b.liqUsd || 0) - (a.liqUsd || 0));
  const best = ps[0] || null;
  return { pools: ps, best, priceUsd: best ? best.priceUsd : null, mcUsd: best ? best.mcUsd : null, liqUsd: ps.reduce((s, p) => s + (p.liqUsd || 0), 0) || null, vol24hUsd: ps.reduce((s, p) => s + p.vol24hUsd, 0), vol5mUsd: ps.reduce((s, p) => s + p.vol5mUsd, 0), trades: ps.reduce((s, p) => s + p.trades, 0), chg24: best ? best.chg24 : null };
}
function tokenRecord(t) {
  const mk = tokenMarket(t.id);
  t.lastActive = Math.max(...[...t.pools].map((id) => (S.pools.get(id) || {}).lastSwap || 0), t.seq);
  return { token: t.id, sym: t.sym, name: t.name, pad: t.pad, padName: t.padName, padCode: t.padCode, labelled: t.labelled, block: t.block, created: t.created, deployer: t.deployer, launcher: t.launcher, tx: t.tx, seq: t.seq, genesis: t.genesis, preWindow: t.preWindow, devBuy: t.devBuy, migrated: t.migrated || null,
    priceUsd: mk.priceUsd, mcUsd: mk.mcUsd != null ? Math.round(mk.mcUsd) : null, liqUsd: mk.liqUsd != null ? Math.round(mk.liqUsd) : null, vol24hUsd: Math.round(mk.vol24hUsd), vol5mUsd: Math.round(mk.vol5mUsd), trades: mk.trades, chg24: mk.chg24 != null ? +mk.chg24.toFixed(1) : null, pools: t.pools.size, link: registry.tokenLink(t.pad, t.id) };
}
const tokens = () => [...S.tokens.values()].filter((t) => t.sym);
const get = (a) => S.tokens.get(lc(a)) || null;
async function deployerOf(a) {
  const t = get(a); if (!t) return null; if (t.deployer) return t.deployer;
  if (t.tx) { try { const rc = await rpc("eth_getTransactionReceipt", [t.tx]); if (rc && rc.from) t.deployer = lc(rc.from); } catch (_) {} }
  return t.deployer || null;
}
function market() {
  const P = [...S.pools.values()];
  const byPad = {};
  let v24 = 0, v5 = 0, liq = 0;
  for (const p of P) {
    const a = vol(p), b = vol(p, 300e3); v24 += a; v5 += b;
    const lv = poolView(p).liqUsd; if (lv && lv < 5e8) liq += lv;
    const k = p.pad || "dex"; byPad[k] = byPad[k] || { pad: k, name: p.padName, vol24hUsd: 0, vol5mUsd: 0, pools: 0 }; byPad[k].vol24hUsd += a; byPad[k].vol5mUsd += b; byPad[k].pools++;
  }
  const watchedMs = S.firstAt ? Date.now() - S.firstAt : 0;
  return { hypeUsd: S.hypeUsd, priceSource: S.priceSource, pools: P.length, tokens: S.tokens.size, volume24hUsd: Math.round(v24), volume5mUsd: Math.round(v5), liquidityUsd: Math.round(liq), swaps: S.counters.swaps,
    launchpads: Object.values(byPad).map((x) => ({ ...x, vol24hUsd: Math.round(x.vol24hUsd), vol5mUsd: Math.round(x.vol5mUsd) })).sort((a, b) => b.vol24hUsd - a.vol24hUsd),
    windowHours: +(Math.min(24, watchedMs / 3600e3 + CFG.backfill * CHAIN.blockMs / 3600e3)).toFixed(1), updatedAt: S.scannedAt };
}
function status() {
  return { latest: S.latest, cursor: S.cursor, lag: S.latest - S.cursor, range: S.range, backfilling: S.backfilling, pools: S.pools.size, tokens: S.tokens.size, pendingNew: S.pendingNew.length, unknownPools: S.unknown.size, counters: S.counters, errors: S.errors, lastError: S.lastError, scannedAt: S.scannedAt, hypeUsd: S.hypeUsd, priceSource: S.priceSource, extraPoolManagers: [...S.extraPMs.values()], rpc: R.stats };
}
S.firstAt = Date.now();
module.exports = { scan, on, applyMeta, T, tokens, get, tokenRecord, tokenMarket, poolsOf, poolCard, market, status, erc20Meta, deployerOf, quoteUsd, isQuote, S, CFG, refreshPrices };
