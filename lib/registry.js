// Launchpad registry for Elysium. A token's launchpad is read from its first pool:
//   v4: (PoolManager, hook) pair from the Initialize event    v3: the factory in PoolCreated    else: the contract the tx called.
// Addresses come from launchpad docs and public community registries (Bitquery, Ascend docs, open-source Elysium tools);
// a hook nobody has labelled yet still shows up, as "Unlabelled hook 0x…" (auto-discovery), so new launchpads are never missed.
// Add or fix entries without code: LAUNCHPADS_JSON='[{"key":"newpad","name":"NewPad","hooks":[{"pm":"shared","hook":"0x…"}]}]'
const { POOL_MANAGERS, V3_FACTORIES, lc } = require("./chain");

const S = "shared";
const PADS = [
  { key: "montra", name: "Montra", code: "MNTR", site: "https://montramarkets.xyz", tokenUrl: "https://montramarkets.xyz/token/{a}", model: "v4 hook on the shared PoolManager",
    hooks: [[S, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec"]], launchers: ["0x38d3ef3a06d18fa3286fb5deafe611be725fcd15", "0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157"], token: "0x063f7cc5339f92a5fd7baf3d22233044fda1f327" },
  { key: "ascend", name: "Ascend", code: "ASCD", site: "https://ascendlaunch.xyz", model: "Kinetiq-aligned · milestone-gated v4 hook (WHYPE / USDC / KNTQ pairs)",
    hooks: [[S, "0xe0def4221b9840a610d4e7d55812a79a6431a8ec"]], launchers: ["0x63f6a8a8d0257c0363251a50cde8a8b1046e4d19", "0xcde2fffa95c9543dec0dcedddfe8d1182ecee438f"] },
  { key: "eleos", name: "Eleos", code: "ELEOS", site: "https://eleos.fun", tokenUrl: "https://eleos.fun/token/{a}", model: "one-tx launch · own v4 PoolManager",
    offline: "eleos.fun does not load and its X account is suspended (2 Dec 2026). Pools still trade on-chain, but nobody runs the launchpad.",
    hooks: [["eleos", "0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc"], ["eleos", "0xb0dcb98508173c29ad57df444ee3e91fc681aacc"]], launchers: ["0x9c73d179b2911e89a4edc47cfd78765990bc6761"], token: "0x20e35aa83473acbc736fd178550845c640b8ce0d" },
  { key: "boxa", name: "BOXA", code: "BOXA", site: "https://boxa.club", tokenUrl: "https://boxa.club/asset?address={a}", model: "own v4 PoolManager + V3 factories · buyback & burn",
    hooks: [["boxa", "0xb3e25cdf4a2f42e7f37ab3ae43bfb90ee8052acc"], ["boxa", "0xbcc1f22d137c1d98dfa5548e4d4261d7aee06acc"], ["boxa", "0xd2f8e16ba85e9d160724e893b3ebce53d00e6acc"], [S, "0x00c002cdae688f39a90cf2ad74c59421c9502acc"]],
    launchers: ["0x00d4c904f74f74c6920c95e3ee807ab3c52dd205", "0x56f810328a4e42e983f7f487f34776680d6cd7ab", "0x8ca88b12bc89b58034c583f1a5df02f7e67d62e1"], token: "0xa3c1d6a8648df3978a38ce1478fbc284c75d95d7" },
  { key: "kleos", name: "Kleos", code: "KLEOS", site: "https://www.thekleos.pro", model: "own v4 PoolManager + KleosSwap V3",
    offline: "The Kleos site closed on 28 Nov 2026. Pools still trade on-chain, but nobody runs the launchpad.",
    hooks: [["kleos", "0x0c835e6a51717a514144d95c7f0a1c640179e0cc"], ["kleos", "0xd5068e7f4e2d70d5efbac6fd28a8407252e1eacc"], ["kleos", "0x772accb053609d361593345e361d2a6854ede8cc"], [S, "0x0fa71294c909b11a0b805df4763ba576c69c2acc"]],
    launchers: ["0x6e3afddc49f5d43858a1fdd48184426ded11029b", "0x2da68edff4588a77b55a829689c382f2acb39502", "0x893217cbf5c054fd6ee56893b313a4b98c4403e4"], token: "0x51c343ed5131f17895991849860b61c2cb0e7e7a" },
  { key: "elyspump", name: "ElysPump", code: "ELYSP", site: "https://elyspump.fun", tokenUrl: "https://elyspump.fun/#/token/{a}", model: "own v4 PoolManager + V3 factory",
    hooks: [["elyspump", "0xe11cafa5901b0aab51eb78251488400f9e4320cc"]], token: "0x7a7ae0e715867fc3b0055192624982017328c60b" },
  { key: "quoted", name: "Quoted", code: "QUOTD", model: "v4 hook on the ElysPump PoolManager", hooks: [["elyspump", "0x92cc902b9ab7cc936ea30ea80d31f43994f4a0cc"]] },
  { key: "elyxa", name: "ELYXA", code: "ELYXA", site: "https://elyxa.trade", tokenUrl: "https://elyxa.trade/token/{a}", model: "own v4 PoolManager · Synapse hook",
    hooks: [["elyxa", "0xe20830b30f2c016194035128e3601d97d5b660cc"]], launchers: ["0x1cb9e9093c940d027c08c63bf7321e146ba0656c"], token: "0xbd61e339a53fe9a27b8dba6dfdb63f443cbec077" },
  { key: "obol", name: "Obol", code: "OBOL", site: "https://tradeobol.world", tokenUrl: "https://tradeobol.world/token/{a}", model: "single-sided v4 pools · 1% transfer tax",
    hooks: [[S, "0xd096377596efd99e3a80431e31cea857c226eacc"], [S, "0x4de07902f28d00736e29aa5739dea2d4ce98aacc"]], launchers: ["0xfee823be55ee12b8c3a76aff0bd69470afaf2348"], token: "0xdc34b3a34a3f84998d2aaea9c31c9c86318b5b51" },
  { key: "volta", name: "Volta", code: "VOLTA", site: "https://www.volta.family", model: "v4 hook on the shared PoolManager",
    hooks: [[S, "0x3ab88ddc3cf2a012af88b60828edb4553697e5dc"]], token: "0x0f79931689af199e7cf868ed1107bba2c83c68f7" },
  { key: "mesa", name: "Mesa", code: "MESA", site: "https://mesa.cx", model: "launcher is the v4 hook", hooks: [[S, "0xe928f2336051cbd5b9d4531c25eadd13f9a82aec"]] },
  { key: "rons", name: "Ronspad", code: "RONS", site: "https://ronspad.fun", tokenUrl: "https://ronspad.fun/token/{a}", model: "V3 single-sided WHYPE pools + v4 hook",
    hooks: [[S, "0xd80e67b50e35d5be06572f0fb2d824cf8173e8ec"]], launchers: ["0x371811b06bd66c93b46f2f1ffd45b65455a2d2a2"], token: "0x44d13223e2024c6f3f957d5c9ab98f8a550061f3" },
  { key: "kstr", name: "KSTR", code: "KSTR", model: "v4 hook on the shared PoolManager", hooks: [[S, "0x302c1afe9998715dcc00f5e8bf5648874d17a0cc"]] },
  { key: "stockium", name: "Stockium", code: "STKM", site: "https://stockium.fun", tokenUrl: "https://stockium.fun/token/{a}", model: "hooked v4 pools + StockiumSwap V3",
    hooks: [[S, "0x91f514cb71ab337873b26f4d8add03841db22aec"]], launchers: ["0x696223f1fbae1a731d7001998dcd5a9fe032a48f"] },
  { key: "perpme", name: "PerpMe", code: "PERP", site: "https://perpme.fun/elysium", model: "spot & perps · v4 hook",
    hooks: [[S, "0xb67656ce894ac93c0164d8490ad23161a77ee000"]], launchers: ["0xe35b622b0d37d57bf3e4d6930a057e58e7ba30be", "0xa338c80bbec54f3439f6af22d21723226abc48bd", "0x682dc0458815d1f4927d366fa91e645c71024d7b"] },
  { key: "chainzy", name: "Chainzy", code: "CHNZ", site: "https://chainzy.io", tokenUrl: "https://chainzy.io/elysium/trade/{a}", model: "V3 DEX + launchpad", hooks: [] },
  { key: "olympad", name: "Olympad", code: "OLYM", site: "https://olympad.fun", model: "one-click V3 launch", hooks: [], launchers: ["0x55c7fcc06339e2d2fc5b444f52c24085c1da2549"] },
  { key: "supercolony", name: "Supercolony", code: "SCOL", model: "V3 launch factory", hooks: [], launchers: ["0x450fa91b21971c605abe31ee479d46cb1182dd7b"] },
].map((p) => ({ ...p, hooks: p.hooks.map(([pm, hook]) => ({ pm: POOL_MANAGERS[pm] || lc(pm), hook: lc(hook) })), launchers: (p.launchers || []).map(lc), token: p.token ? lc(p.token) : null }));

try {
  for (const p of JSON.parse(process.env.LAUNCHPADS_JSON || "[]")) {
    const norm = { ...p, hooks: (p.hooks || []).map((h) => ({ pm: POOL_MANAGERS[h.pm] || lc(h.pm || POOL_MANAGERS.shared), hook: lc(h.hook) })), launchers: (p.launchers || []).map(lc), token: p.token ? lc(p.token) : null };
    const ex = PADS.find((x) => x.key === p.key);
    if (ex) Object.assign(ex, { ...norm, hooks: [...ex.hooks, ...norm.hooks], launchers: [...ex.launchers, ...norm.launchers] }); else PADS.push({ code: String(p.key).toUpperCase().slice(0, 5), model: "Launchpad", ...norm });
  }
} catch (e) { console.warn("LAUNCHPADS_JSON ignored:", e.message); }

const BY_HOOK = new Map(), BY_LAUNCHER = new Map(), BY_TOKEN = new Map();
for (const p of PADS) {
  for (const h of p.hooks) BY_HOOK.set(h.pm + ":" + h.hook, p);
  for (const l of p.launchers) BY_LAUNCHER.set(l, p);
  if (p.token) BY_TOKEN.set(p.token, p);
}
const PM_NAME = Object.fromEntries(Object.entries(POOL_MANAGERS).map(([k, v]) => [v, k]));
// launchpads that own a whole PoolManager: an unknown hook there still belongs to them
const PM_OWNER = { [POOL_MANAGERS.boxa]: "boxa", [POOL_MANAGERS.kleos]: "kleos", [POOL_MANAGERS.elyspump]: "elyspump", [POOL_MANAGERS.elyxa]: "elyxa", [POOL_MANAGERS.eleos]: "eleos" };

// auto-discovered hooks (not in the registry): key "hook:<addr>" -> stats
const DISCOVERED = new Map();
const ZERO = "0x0000000000000000000000000000000000000000";
const get = (key) => PADS.find((p) => p.key === key) || null;

/** Which launchpad does a v4 pool belong to? Returns {key, name, code, labelled}. */
function forV4(pm, hook, txTo) {
  pm = lc(pm); hook = lc(hook);
  const hit = BY_HOOK.get(pm + ":" + hook);
  if (hit) return { key: hit.key, name: hit.name, code: hit.code, labelled: true };
  const viaLauncher = txTo && BY_LAUNCHER.get(lc(txTo));
  if (viaLauncher) return { key: viaLauncher.key, name: viaLauncher.name, code: viaLauncher.code, labelled: true };
  if (PM_OWNER[pm]) { const o = get(PM_OWNER[pm]); return { key: o.key, name: o.name, code: o.code, labelled: true }; }
  if (!hook || hook === ZERO) return { key: "dex", name: "Direct v4", code: "DEX", labelled: true };
  const key = "hook:" + hook.slice(2, 10);
  let d = DISCOVERED.get(key);
  if (!d) { d = { key, hook, pm, name: "Hook " + hook.slice(0, 6) + "…" + hook.slice(-4), code: "H·" + hook.slice(2, 6).toUpperCase(), pools: 0, launchers: new Map(), first: Date.now() }; DISCOVERED.set(key, d); }
  d.pools++;
  if (txTo) d.launchers.set(lc(txTo), (d.launchers.get(lc(txTo)) || 0) + 1);
  return { key, name: d.name, code: d.code, labelled: false };
}
function forV3(factory, txTo) {
  const f = V3_FACTORIES[lc(factory)];
  const viaLauncher = txTo && BY_LAUNCHER.get(lc(txTo));
  if (f && f.pad !== "dex") { const p = get(f.pad); if (p) return { key: p.key, name: p.name, code: p.code, labelled: true }; }
  if (viaLauncher) return { key: viaLauncher.key, name: viaLauncher.name, code: viaLauncher.code, labelled: true };
  return { key: "dex", name: f ? f.name : "V3 DEX", code: "DEX", labelled: true };
}
// a launchpad marked offline never gets a link: an abandoned domain can be bought and turned into a phishing page
const tokenLink = (key, addr) => { const p = get(key); if (!p || p.offline) return null; return p.tokenUrl ? p.tokenUrl.replace("{a}", addr) : p.site || null; };
const platformToken = (addr) => BY_TOKEN.get(lc(addr)) || null;
// every hook, launcher and PoolManager we know: never counted as a holder
function infra() {
  const s = new Set(Object.values(POOL_MANAGERS));
  for (const p of PADS) { for (const h of p.hooks) s.add(h.hook); for (const l of p.launchers) s.add(l); }
  for (const d of DISCOVERED.values()) s.add(d.hook);
  for (const f of Object.keys(V3_FACTORIES)) s.add(f);
  return s;
}

function forWeb() {
  const pads = PADS.map((p) => ({ id: p.key, name: p.name, code: p.code, model: p.model || "", site: p.offline ? null : p.site || null, offline: p.offline || null, token: p.token, pms: [...new Set(p.hooks.map((h) => PM_NAME[h.pm] || h.pm))], hooks: p.hooks.length, labelled: true }));
  for (const d of DISCOVERED.values()) pads.push({ id: d.key, name: d.name, code: d.code, model: `Unlabelled v4 hook on the ${PM_NAME[d.pm] || "?"} PoolManager · ${d.pools} pools seen`, hook: d.hook, launchers: [...d.launchers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, n]) => ({ address: a, pools: n })), labelled: false });
  pads.push({ id: "dex", name: "Direct DEX", code: "DEX", model: "Pool created directly on Uniswap or another DEX (no launchpad hook)", labelled: true });
  return { chain: { id: 99901, name: "Elysium", poolManagers: Object.entries(POOL_MANAGERS).map(([k, v]) => ({ name: k, address: v })) }, launchpads: pads };
}

module.exports = { PADS, get, forV4, forV3, tokenLink, platformToken, infra, forWeb, DISCOVERED, PM_NAME };
