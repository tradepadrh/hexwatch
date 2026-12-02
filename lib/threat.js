// THREAT SCANNER: heuristic danger signals for one Elysium token, from real on-chain data.
// Every signal carries its evidence. Signals are not verdicts: the UI and the AI say so.
// Sources: Transfer logs + balanceOf (RPC), launch record + pools (scanner), swap test (quoters), explorer as fallback.
const { rpc, keccak256, hexToInt, toHex, addrOf } = require("./rpc");
const { CHAIN, POOL_MANAGERS, ZERO, lc } = require("./chain");

const T_TRANSFER = keccak256("Transfer(address,address,uint256)");
const DEAD = "0x000000000000000000000000000000000000dead";
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "?");
const pct = (x) => (x * 100).toFixed(x < 0.1 ? 1 : 0) + "%";
const usd = (x) => "$" + Math.round(x).toLocaleString("en-US");

const CFG = {
  maxBlocks: +process.env.THREAT_MAX_BLOCKS || 600000, // ~17 hours at 100 ms blocks; older history comes from the explorer
  maxLogs: +process.env.THREAT_MAX_LOGS || 40000,
  candidates: +process.env.THREAT_BALANCE_CANDIDATES || 40,
  ttlMs: (+process.env.THREAT_CACHE_SECONDS || 600) * 1000,
  swapUsd: +process.env.THREAT_SWAP_USD || 50,
  bundleBlocks: +process.env.THREAT_BUNDLE_BLOCKS || 10, // 10 blocks = ~1 s on Elysium
};
// brands that get copied: STRONG ones also match as a prefix (e.g. "KINETIQAI"), EXACT ones only as the whole ticker
// (on Elysium "HYPE-something" memes and launchpad-named memes are normal, so prefix matches there would be noise)
const BRANDS = (process.env.IMPERSONATION_WATCHLIST || "HYPERLIQUID,KINETIQ,KNTQ,KHYPE,ELYSIUM,HYPEREVM,HYPERCORE,UNISWAP,OPENAI,NVIDIA,TESLA,BITCOIN,ETHEREUM,SOLANA").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const EXACT = (process.env.IMPERSONATION_EXACT || "HYPE,WHYPE,PURR,USDC,USDT,USDE,BTC,ETH,SOL,MONTRA,ASCEND,EOS,BOXA,KLEOS,ELYSP,ELYXA,OBOL,VOLTA,RONS,STOCKIUM,TRUMP,ELON,PEPE,DOGE").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const CANON_GLYPH = { "0": "O", "1": "I", "3": "E", "4": "A", "5": "S", "$": "S" };
const canon = (x) => String(x || "").toUpperCase().split("").map((c) => CANON_GLYPH[c] || c).join("").replace(/[^A-Z]/g, "").replace(/(OFFICIAL|REAL|INU|AI|V2|V3|X|2|3)$/, "");

// Explorer (Blockscout-style API) fallback for holder lists and contract creators.
async function bsJSON(path) {
  const r = await fetch(CHAIN.explorerApi + path, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; HexwatchElysium/1.0)" } });
  if (!r.ok) throw new Error("explorer HTTP " + r.status);
  return r.json();
}
async function holdersFromExplorer(a) {
  const [info, list, acct] = await Promise.all([bsJSON(`/api/v2/tokens/${a}`), bsJSON(`/api/v2/tokens/${a}/holders`), bsJSON(`/api/v2/addresses/${a}`).catch(() => ({}))]);
  const count = +(info.holders_count != null ? info.holders_count : info.holders);
  const items = (list.items || []).map((h) => ({ address: lc(h.address && h.address.hash), contract: !!(h.address && h.address.is_contract), name: (h.address && h.address.name) || "", value: BigInt(h.value || "0") }));
  return { count: Number.isFinite(count) ? count : null, items, creator: acct && acct.creator_address_hash ? lc(acct.creator_address_hash) : null };
}
const originCache = new Map();
async function explorerOrigin(a) {
  if (originCache.has(a)) return originCache.get(a);
  const acct = await bsJSON(`/api/v2/addresses/${a}`);
  const txh = acct.creation_transaction_hash || acct.creation_tx_hash || null;
  let tx = null; if (txh) { try { tx = await bsJSON(`/api/v2/transactions/${txh}`); } catch (_) {} }
  const o = { creator: lc(acct.creator_address_hash) || null, tx: txh, block: tx ? +(tx.block_number || tx.block) || null : null, created: (tx && tx.timestamp) || null, from: tx && tx.from ? lc(tx.from.hash) : null };
  originCache.set(a, o); return o;
}

let range = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getWindow(filter, a, b, tries = 0) {
  try { return await rpc("eth_getLogs", [{ ...filter, fromBlock: toHex(a), toBlock: toHex(b) }]); }
  catch (e) {
    const msg = String(e.message || e);
    if (/too many requests|rate.?limit|429|capacity|throttl/i.test(msg) && tries < 3) { await sleep(500 * (tries + 1) + Math.random() * 400); return getWindow(filter, a, b, tries + 1); }
    if (b - a > 200 && /range|limit|too many|exceed|size|10000|results|timeout|query|block/i.test(msg)) {
      range = Math.max(200, Math.floor((b - a + 1) / 2));
      const mid = a + Math.floor((b - a) / 2);
      return [...(await getWindow(filter, a, mid)), ...(await getWindow(filter, mid + 1, b))];
    }
    throw e;
  }
}
async function getLogs(filter, from, to, cap) {
  const wins = []; for (let a = from; a <= to; a += range) wins.push([a, Math.min(to, a + range - 1)]);
  const out = [];
  for (let i = 0; i < wins.length; i += 4) {
    const parts = await Promise.all(wins.slice(i, i + 4).map(([a, b]) => getWindow(filter, a, b)));
    for (const p of parts) out.push(...p);
    if (out.length >= cap) return { logs: out, truncated: true };
  }
  return { logs: out, truncated: false };
}
const balanceOf = async (token, who) => { try { const r = await rpc("eth_call", [{ to: token, data: "0x70a08231" + who.slice(2).padStart(64, "0") }, "latest"]); return r && r !== "0x" ? BigInt(r) : 0n; } catch (_) { return null; } };
// EIP-7702 delegated EOAs ("0xef0100" + address) are still people's wallets
const isContract = async (a) => { try { const c = await rpc("eth_getCode", [a, "latest"]); return !!c && c !== "0x" && !/^0xef0100[0-9a-f]{40}$/i.test(c); } catch (_) { return false; } };
const totalSupply = async (token) => { try { const r = await rpc("eth_call", [{ to: token, data: "0x18160ddd" }, "latest"]); return r && r !== "0x" ? BigInt(r) : 0n; } catch (_) { return 0n; } };

/** deps: { scanner, registry, swapTestToken(addr, usd), official:{ca,ticker,name} } */
function createThreat(deps) {
  const { scanner, registry } = deps;
  const cache = new Map();

  async function scan(addrIn, { force = false } = {}) {
    const a = lc(addrIn);
    const hit = cache.get(a);
    if (!force && hit && Date.now() - hit.at < CFG.ttlMs) return hit.data;

    const L = scanner.get(a);
    const signals = [], checks = [], notEvaluated = [];
    const add = (id, label, weight, evidence) => signals.push({ id, label, weight, evidence });
    const ok = (label) => checks.push(label);

    // ---------- identity ----------
    let meta = { symbol: L && L.sym, name: L && L.name, decimals: 18 };
    try { const m = await scanner.erc20Meta(a); meta = { symbol: m.symbol || meta.symbol, name: m.name || meta.name, decimals: m.decimals == null ? 18 : m.decimals }; } catch (_) {}
    const supply = await totalSupply(a);
    const mk = scanner.tokenMarket(a);
    const pools = mk.pools;
    let origin = null;
    if (!L || L.preWindow) { try { origin = await explorerOrigin(a); } catch (_) {} }
    const best = pools[0] || null;
    const launchpad = L ? L.pad : best ? best.pad : null;
    const launchpadName = L ? L.padName : best ? best.padName : null;
    const padInfo = launchpad && deps.registry && deps.registry.get ? deps.registry.get(launchpad) : null;
    const platform = registry.platformToken(a);

    // ---------- holders, creator, bundle (Transfer logs) ----------
    let latest = 0;
    try { latest = hexToInt(await rpc("eth_blockNumber", [])); } catch (e) { notEvaluated.push("Everything on-chain (RPC unreachable)"); }
    const poolBlocks = pools.map((p) => p.block).filter((x) => x != null);
    const startBlock = L && L.block && !L.preWindow ? L.block : origin && origin.block ? origin.block : poolBlocks.length ? Math.min(...poolBlocks) : latest ? latest - CFG.maxBlocks : 0;
    const metrics = { supply: supply.toString(), decimals: meta.decimals, launchBlock: startBlock || null, devBuy: L ? L.devBuy : null };
    let deployer = L ? await scanner.deployerOf(a) : origin && (origin.from || origin.creator) ? origin.from || origin.creator : null;
    const infra = registry.infra();
    for (const x of [ZERO, DEAD, a, ...Object.values(POOL_MANAGERS)]) infra.add(x);
    for (const p of pools) { if (p.address) infra.add(p.address); if (p.hook) infra.add(p.hook); }
    if (L && L.launcher) infra.add(L.launcher);

    const creatorChecks = (H) => {
      if (!deployer) { notEvaluated.push("Creator checks (creator wallet not identified)"); return; }
      metrics.creatorPct = H.share(H.now);
      if (H.burned != null) metrics.creatorBurnedPct = H.share(H.burned);
      if (H.burned > 0n) ok(`Creator burned ${pct(metrics.creatorBurnedPct)} of supply to a dead address`);
      if (metrics.creatorPct > 0.1) add("CREATOR_CONCENTRATION", "CREATOR CONCENTRATION", 20, `Creator wallet ${short(deployer)} holds ${pct(metrics.creatorPct)} of supply.`);
      else ok(`Creator holds ${pct(metrics.creatorPct)} of supply`);
      if (H.peak != null) {
        const kept = H.now + (H.burned || 0n);
        metrics.creatorExitPct = H.peak > 0n ? Math.max(0, 1 - Number(((kept > H.peak ? H.peak : kept) * 1000000n) / H.peak) / 1e6) : 0;
        if (H.peak > 0n && metrics.creatorExitPct >= 0.5) add("CREATOR_EXIT", "CREATOR EXIT", 25, `Creator ${short(deployer)} has moved out ${pct(metrics.creatorExitPct)} of their peak position.`);
        else if (H.peak > 0n) ok("Creator has not exited their position");
      }
      const serial = scanner.tokens().filter((t) => t.deployer === deployer && t.id !== a).length;
      metrics.creatorLaunches = serial;
      if (serial >= 3) add("SERIAL_LAUNCHER", "SERIAL LAUNCHER", 15, `Same creator launched ${serial} other tokens while Hexwatch was watching.`);
    };

    if (latest && supply > 0n) {
      const share = (b) => Number((b * 1000000n) / supply) / 1e6;
      const from = Math.max(1, Math.max(startBlock, latest - CFG.maxBlocks));
      try {
        const { logs, truncated } = await getLogs({ address: a, topics: [T_TRANSFER] }, from, latest, CFG.maxLogs);
        metrics.transfers = logs.length; metrics.partialHistory = truncated || from > startBlock;
        const net = new Map(), running = new Map(), peak = new Map(), early = new Set(), burnedBy = new Map();
        const BURN = new Set([ZERO, DEAD, "0x0000000000000000000000000000000000000001", "0xdead000000000000000042069420694206942069"]);
        let firstMint = null;
        for (const lg of logs) {
          if (lg.topics.length !== 3) continue;
          const f = addrOf(lg.topics[1]), t = addrOf(lg.topics[2]), v = BigInt(lg.data && lg.data !== "0x" ? lg.data : "0x0"), bn = hexToInt(lg.blockNumber);
          if (f === ZERO && !firstMint) firstMint = lg;
          net.set(t, (net.get(t) || 0n) + v); net.set(f, (net.get(f) || 0n) - v);
          const rt = (running.get(t) || 0n) + v; running.set(t, rt); if (rt > (peak.get(t) || 0n)) peak.set(t, rt);
          running.set(f, (running.get(f) || 0n) - v);
          if (BURN.has(t) && f !== ZERO) burnedBy.set(f, (burnedBy.get(f) || 0n) + v);
          if (startBlock && bn <= startBlock + CFG.bundleBlocks && infra.has(f) && !infra.has(t)) early.add(t);
        }
        if (!deployer && firstMint) { try { const rc = await rpc("eth_getTransactionReceipt", [firstMint.transactionHash]); if (rc && rc.from) deployer = lc(rc.from); } catch (_) {} }
        if (deployer) early.delete(deployer);
        metrics.deployer = deployer;

        const cand = [...net.entries()].filter(([x, v]) => v > 0n && !infra.has(x)).sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0)).slice(0, CFG.candidates).map(([x]) => x);
        if (deployer && !cand.includes(deployer)) cand.push(deployer);
        const bal = new Map(), contracts = new Set();
        for (let i = 0; i < cand.length; i += 8) await Promise.all(cand.slice(i, i + 8).map(async (x) => { const b = await balanceOf(a, x); if (b != null) bal.set(x, b); if (await isContract(x)) contracts.add(x); }));
        const eoa = [...bal.entries()].filter(([x, b]) => b > 0n && !contracts.has(x)).sort((x, y) => (y[1] > x[1] ? 1 : -1));
        metrics.holders = [...net.values()].filter((v) => v > 0n).length;
        metrics.top10Pct = share(eoa.slice(0, 10).reduce((s, [, b]) => s + b, 0n));
        metrics.top = eoa.slice(0, 10).map(([x, b]) => ({ address: x, pct: +(share(b) * 100).toFixed(2), creator: x === deployer }));
        metrics.bundle = early.size;
        creatorChecks({ share, now: bal.get(deployer) || 0n, peak: peak.get(deployer) || 0n, burned: burnedBy.get(deployer) || 0n });
        if (metrics.top10Pct > 0.45) add("TOP10_CONCENTRATION", "TOP-10 CONCENTRATION", 15, `Top 10 holder wallets control ${pct(metrics.top10Pct)} of supply (contracts, pools and hooks excluded).`);
        else ok(`Top 10 wallets hold ${pct(metrics.top10Pct)} of supply`);
        if (startBlock && !metrics.partialHistory) {
          if (early.size >= 5) add("BUNDLED_GENESIS", "BUNDLED GENESIS", 20, `${early.size} wallets received tokens within ${CFG.bundleBlocks} blocks (~${(CFG.bundleBlocks * CHAIN.blockMs / 1000).toFixed(1)} s) of launch.`);
          else ok(`${early.size} early buyer${early.size === 1 ? "" : "s"} in the first ${CFG.bundleBlocks} blocks`);
        }
        if (metrics.partialHistory) notEvaluated.push("Full transfer history (token older than the scan window: holder count is a lower bound, bundle check skipped)");
      } catch (e) {
        const why = String(e.message || e).slice(0, 80);
        try {
          const H = await holdersFromExplorer(a);
          if (!deployer && H.creator) deployer = H.creator;
          for (const h of H.items) if (/Pool|Router|Vault|Locker|Hook|Manager|Escrow/i.test(h.name || "")) infra.add(h.address);
          const eoa = H.items.filter((h) => h.value > 0n && !h.contract && !infra.has(h.address));
          metrics.source = "explorer"; metrics.holders = H.count != null ? H.count : H.items.length;
          metrics.top10Pct = share(eoa.slice(0, 10).reduce((s, h) => s + h.value, 0n));
          metrics.top = eoa.slice(0, 10).map((h) => ({ address: h.address, pct: +(share(h.value) * 100).toFixed(2), creator: h.address === deployer }));
          metrics.deployer = deployer;
          const mine = H.items.find((h) => h.address === deployer);
          creatorChecks({ share, now: mine ? mine.value : 0n, peak: null, burned: null });
          if (metrics.top10Pct > 0.45) add("TOP10_CONCENTRATION", "TOP-10 CONCENTRATION", 15, `Top 10 holder wallets control ${pct(metrics.top10Pct)} of supply (contracts and pools excluded).`);
          else ok(`Top 10 wallets hold ${pct(metrics.top10Pct)} of supply`);
          notEvaluated.push("Creator exit & bundled genesis (need full transfer history; RPC busy, holders read from the explorer)");
        } catch (e2) {
          notEvaluated.push("Holder & creator checks (RPC busy: " + why + "; explorer: " + String(e2.message || e2).slice(0, 60) + ")");
        }
      }
    }

    // ---------- name / ticker ----------
    const c = canon(meta.symbol), cn = canon(meta.name);
    const official = deps.official && deps.official.ca ? lc(deps.official.ca) : "";
    const offTick = deps.official ? canon(deps.official.ticker) : "";
    const brandHit = platform || a === official ? null : BRANDS.find((b) => c === b || cn === b || (b.length >= 4 && (c.startsWith(b) || cn.startsWith(b)))) || EXACT.find((b) => c === b);
    if (padInfo && padInfo.offline) add("LAUNCHPAD_OFFLINE", "LAUNCHPAD OFFLINE", 10, `Launched on ${padInfo.name}. ${padInfo.offline}`);
    if (official && a !== official && offTick && (c === offTick || cn === offTick)) add("TICKER_IMPERSONATION", "IMPERSONATES THIS PROJECT", 30, `Uses the ${deps.official.ticker} name but is NOT the official contract.`);
    else if (brandHit) add("TICKER_IMPERSONATION", "TICKER IMPERSONATION", 10, `Name/ticker ${meta.symbol} borrows the ${brandHit} brand.`);
    else {
      const mine = mk.liqUsd || 0;
      let bestOther = null;
      for (const t of scanner.tokens()) if (t.id !== a && canon(t.sym) === c && c.length >= 2) { const l = scanner.tokenMarket(t.id).liqUsd || 0; if (!bestOther || l > bestOther.liq) bestOther = { id: t.id, liq: l }; }
      if (bestOther && bestOther.liq > Math.max(1000, mine) * 3) add("CLONE_TICKER", "CLONE TICKER", 15, `Same ticker as a deeper token ${short(bestOther.id)} with ~${usd(bestOther.liq)} liquidity.`);
      else ok("No ticker impersonation detected");
    }
    if (platform) ok(`Official platform token of ${platform.name}`);

    // ---------- market: launch pool depth, real volume, swap test, hook ----------
    if (pools.length) {
      const deep = pools.filter((p) => (p.liqUsd || 0) >= 500);
      const vol = pools.reduce((s, p) => s + p.vol24hUsd, 0), real = deep.reduce((s, p) => s + Math.min(p.vol24hUsd, (p.liqUsd || 0) * 10), 0);
      metrics.liquidityUsd = Math.round(mk.liqUsd || 0); metrics.volume24hUsd = Math.round(vol); metrics.mcUsd = mk.mcUsd != null ? Math.round(mk.mcUsd) : null;
      metrics.realVolumePct = vol ? Math.round((real / vol) * 100) : 100;
      metrics.sellable5Usd = Math.round(pools.reduce((s, p) => s + (p.sellable5Usd || 0), 0));
      metrics.venue = best.venue; metrics.hook = best.hook || null; metrics.raisedUsd = best.raisedUsd;
      if (vol >= 1000 && real / vol < 0.5) add("FAKE_VOLUME", "INFLATED VOLUME", 10, `Only ${metrics.realVolumePct}% of the volume seen is plausible for its liquidity.`);
      if (best.liqUsd == null) notEvaluated.push("Exit depth (no swap seen yet, pool liquidity unknown)");
      else if (metrics.sellable5Usd < 2000) add("THIN_EXIT", "THIN EXIT", 10, `Only ~${usd(metrics.sellable5Usd)} can be sold before the price drops 5%.`);
      else ok(`~${usd(metrics.sellable5Usd)} sellable before -5%`);
      if (best.kind === "v4" && best.hook && best.hook !== ZERO && String(best.pad || "").startsWith("hook:")) add("UNLABELLED_HOOK", "UNLABELLED HOOK", 10, `Main pool runs hook ${short(best.hook)}, which no known Elysium launchpad uses. Its code is unaudited by this scanner.`);
      try {
        const st = await deps.swapTestToken(a, CFG.swapUsd);
        const b = st && st.best;
        if (b) {
          metrics.swapTest = { verdict: b.verdict, lossPct: +b.lossPct.toFixed(2), hookTaxPct: +(b.hookTaxPct || 0).toFixed(2), venue: b.venue, usd: CFG.swapUsd, hook: b.hook };
          if (b.verdict === "NO EXIT" || b.verdict === "HOOK TRAP") add("HONEYPOT", "SELL BLOCKED", 40, `Swap test: a $${CFG.swapUsd} round trip returned only ${(100 - b.lossPct).toFixed(1)}% (${b.verdict}).`);
          else if (b.verdict === "HOOK TAX") add("HOOK_TAX", "HOOK TAX", 15, `Swap test: the pool's v4 hook takes ~${b.hookTaxPct.toFixed(1)}% beyond normal fees.`);
          else ok(`Swap test: sell path executes (${b.lossPct.toFixed(1)}% round-trip cost on ${b.venue})`);
          const knownHook = best.kind === "v4" && best.pad && best.pad !== "dex" && !String(best.pad).startsWith("hook:");
          if (b.hook && b.hook.hooked && knownHook) ok(`Pool hook belongs to ${best.padName} (known launchpad); swap test measured its effect`);
          else if (b.hook && b.hook.hooked && (b.hook.canBlockExit || b.hook.canTaxSwaps) && !signals.some((s) => ["HONEYPOT", "HOOK_TAX", "UNLABELLED_HOOK"].includes(s.id))) add("CUSTOM_HOOK", "CUSTOM HOOK LOGIC", 10, `Pool runs a v4 hook with ${b.hook.flags.join(", ")} permissions.`);
        } else if (st && st.results && st.results.length && st.results.every((r) => r.error)) notEvaluated.push("Swap test (no quote: " + String(st.results[0].error).slice(0, 70) + ")");
        else notEvaluated.push("Swap test (no pool with a known price yet)");
      } catch (e) { notEvaluated.push("Swap test (" + String(e.message || e).slice(0, 60) + ")"); }
    } else notEvaluated.push("Market checks (no pool found for this token yet)");

    const score = Math.min(100, signals.reduce((s, x) => s + x.weight, 0));
    const level = score >= 75 ? "CRITICAL" : score >= 50 ? "HIGH" : score >= 25 ? "ELEVATED" : "LOW";
    const data = {
      token: a, symbol: meta.symbol || null, name: meta.name || null, launchpad, launchpadName, platformToken: platform ? platform.name : null,
      created: L ? L.created : origin ? origin.created : null, block: startBlock || null, launchTx: L ? L.tx || null : origin ? origin.tx : null,
      score, level, signals: signals.sort((x, y) => y.weight - x.weight), checks, notEvaluated, metrics,
      disclaimer: "Heuristic signals from on-chain data. Not a verdict, not an accusation, not advice. A low score does not mean safe.",
      scannedAt: new Date().toISOString(),
    };
    if (latest) cache.set(a, { at: Date.now(), data });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return data;
  }
  const cached = (x) => { const h = cache.get(lc(x)); return h ? h.data : null; };
  const recent = () => [...cache.values()].map((h) => h.data);
  return { scan, cached, recent };
}
module.exports = { createThreat, CFG };
