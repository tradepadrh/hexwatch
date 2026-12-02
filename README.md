# HEXWATCH · ELYSIUM

*Observatorium AI live untuk Elysium, L2 Hyperliquid buatan Kinetiq (chain 99901, gas HYPE).*

HEXWATCH · ELYSIUM memantau setiap token baru dari **semua launchpad Elysium**. Ia membaca harga, likuiditas, dan volume langsung dari chain, lalu menilai sinyal bahaya dengan bukti on-chain. Untuk tiap token ada **Genesis Certificate**, dan ada AI agent yang menjawab pertanyaan dari data live.

Ini adalah saudara dari [observagent](https://github.com/tradepadrh/observagent) (Robinhood Chain), tetapi lapisan datanya ditulis ulang khusus untuk Elysium.

- **Server Node 18+ tanpa dependensi.** Satu service menyajikan web, JSON API, SSE live, dan endpoint AI.
- **Satu sumber data: RPC Elysium.** Tidak perlu DexPaprika atau indexer berbayar. Pool, harga, likuiditas, volume, launch, dan swap dibaca langsung dari event on-chain.

## Kenapa Elysium butuh scanner sendiri

Hampir semua launchpad Elysium berjalan di atas **Uniswap v4**. Ada dua jenis:

- **Hook** di PoolManager bersama milik Uniswap: Montra, Ascend, Volta, Mesa, Obol, KSTR, Stockium, PerpMe, Ronspad.
- **PoolManager v4 sendiri**: BOXA, Kleos, ElysPump (+ Quoted), ELYXA, Eleos.

Ada juga launchpad yang memakai factory V3 sendiri: BOXA, Kleos, ElysPump, Ronspad, Chainzy, Olympad, Supercolony, StockiumSwap.

Karena itu launchpad sebuah token ditentukan dari **pasangan (PoolManager, hook)** di event `Initialize`, atau dari factory di event `PoolCreated`. Cara ini lebih andal daripada menebak dari mint ERC-20.

## Arsitektur

```
Railway (1 service)
└── server.js
    ├── lib/chain.js       konstanta Elysium: RPC, 6 PoolManager v4, Uniswap v2/v3/v4, 13 factory V3, quote asset (HYPE/WHYPE/USDC/KNTQ)
    ├── lib/registry.js    18 launchpad berlabel (hook, launcher, token platform) + auto-discovery hook baru
    ├── lib/scanner.js     SATU eth_getLogs per jendela blok: Initialize, PoolCreated, PairCreated, Swap v4/v3/v2, Sync
    │                      → launch vs pool baru vs migrasi, harga (sqrtPriceX96), likuiditas virtual, volume, whale trade, harga HYPE
    ├── lib/swaptest.js    simulasi beli → jual (read-only) lewat V4Quoter; untuk PoolManager milik launchpad, kode quoter
    │                      dijalankan lewat eth_call state override, jadi pajak hook bisa diukur di semua venue
    ├── lib/threat.js      14 sinyal bahaya berbobot, masing-masing dengan bukti
    ├── lib/cluster.js     peta wallet yang saling terhubung (funder sama, beli di blok sama, transfer antar holder)
    ├── lib/ai.js          AI agent (Groq / Gemini / OpenRouter / OpenAI / Anthropic) + tools; tanpa key = local core gratis
    ├── lib/holder.js      Holder Pass (tanda tangan gratis, tier sesuai saldo)
    ├── lib/watch.js       watchlist + alert Telegram untuk holder
    └── public/index.html  UI baru: "the river" (aliran launch live), Arrivals, Launchpads, Threat radar, Markets, Activity, Ask
```

### Cara harga & likuiditas dihitung (tanpa indexer)

- **Harga** dibaca dari `sqrtPriceX96` setiap event Swap, atau dari `Sync` untuk V2.
- **Likuiditas.** Pool dengan likuiditas aktif L di harga √P berperilaku seperti pool constant-product dengan cadangan quote virtual `L·√P` (kalau token = currency0) atau `L/√P` (kalau token = currency1). Dari situ didapat likuiditas (2× cadangan quote) dan **exit depth**, yaitu berapa dolar yang bisa dijual sebelum harga turun 5% (`cadangan × (1 − √0,95)`).
- **Market cap** = harga × totalSupply.
- **Harga HYPE** diambil dari pool USDC/WHYPE di Elysium. Kalau gagal, fallback ke harga mid dari API publik Hyperliquid, lalu ke variabel `HYPE_USD`.
- **Volume** dihitung dari swap sejak server mulai memantau, ditambah jendela backfill sekitar 1 jam. Angka 24 jam penuh baru tercapai setelah server jalan 24 jam.

### Launch, pool, migrasi

- **Launch**: pool baru yang transaksinya juga me-mint token itu, atau pool pertama sebuah token di launchpad berlabel.
- **Pool**: pool tambahan untuk token yang sudah dikenal.
- **Migrasi**: pool baru token launchpad di venue lain, misalnya pindah dari hook Montra ke Uniswap V3.
- **Dev buy**: token yang diterima pembuat di transaksi launch, ditampilkan sebagai % supply.

### Auto-discovery

Hook v4 yang belum ada di registry tetap muncul sebagai launchpad **"Hook 0xabcd…"** (warna violet di UI), lengkap dengan kontrak launcher yang memanggilnya. PoolManager v4 baru, misalnya launchpad yang mem-fork Uniswap v4, juga otomatis ditangkap (`AUTO_DISCOVER_POOL_MANAGERS=1`).

Untuk memberi label, pakai `LAUNCHPADS_JSON` tanpa ubah kode:

```
LAUNCHPADS_JSON=[{"key":"newpad","name":"NewPad","site":"https://newpad.xyz","hooks":[{"pm":"shared","hook":"0x…"}],"launchers":["0x…"]}]
```

`pm` boleh diisi `shared`, `boxa`, `kleos`, `elyspump`, `elyxa`, `eleos`, atau alamat PoolManager.

## Threat scanner: sinyal dan bobot

| Sinyal | Bobot | Sumber |
|---|---|---|
| SELL BLOCKED | 40 | Swap test: hasil round trip ≤ 50% (`NO EXIT` / `HOOK TRAP`) |
| IMPERSONATES THIS PROJECT | 30 | Memakai ticker/nama project ini, tapi bukan `TOKEN_CA` |
| CREATOR EXIT | 25 | Pembuat sudah memindahkan ≥ 50% dari posisi puncaknya (burn tidak dihitung) |
| CREATOR CONCENTRATION | 20 | Pembuat memegang > 10% supply |
| BUNDLED GENESIS | 20 | ≥ 5 wallet menerima token dalam 10 blok pertama (~1 detik di Elysium) |
| TOP-10 CONCENTRATION | 15 | 10 wallet teratas (bukan kontrak/pool/hook) memegang > 45% |
| SERIAL LAUNCHER | 15 | Pembuat yang sama meluncurkan ≥ 3 token lain selama dipantau |
| HOOK TAX | 15 | Swap test: hook mengambil ≥ 10% di atas fee normal |
| CLONE TICKER | 15 | Ticker sama dengan token lain yang likuiditasnya jauh lebih dalam |
| TICKER IMPERSONATION | 10 | Meniru brand (Hyperliquid, Kinetiq, KNTQ, kHYPE, …) atau persis ticker HYPE/USDC/token launchpad |
| UNLABELLED HOOK | 10 | Pool utama memakai hook yang tidak dipakai launchpad mana pun yang dikenal |
| CUSTOM HOOK LOGIC | 10 | Hook tak dikenal punya izin `beforeSwap` / `*ReturnsDelta` |
| THIN EXIT | 10 | Kurang dari $2.000 bisa dijual sebelum harga turun 5% |
| INFLATED VOLUME | 10 | Kurang dari 50% volume masuk akal untuk likuiditasnya |

Skor adalah jumlah bobot (maks 100): LOW < 25 ≤ ELEVATED < 50 ≤ HIGH < 75 ≤ CRITICAL. Hook milik launchpad berlabel **tidak** dihukum hanya karena izinnya; efek nyatanya diukur oleh swap test. **Ini sinyal heuristik, bukan vonis.** UI dan AI tidak pernah memakai kata "scam".

## Deploy: GitHub → Railway

### 1. Push ke GitHub
1. Buat repo kosong `tradepadrh/hexwatch` (boleh private).
2. Simpan zip project di folder Downloads dengan nama `hexwatch*.zip`, lalu dari Git Bash:
   ```bash
   bash push.sh "Hexwatch Elysium v1"         # branch dev
   bash push.sh "Hexwatch Elysium v1" main    # branch main (production)
   ```
   `.env` dan folder `data/` tidak ikut ter-push (sudah di `.gitignore`), jadi key kamu aman.

### 2. Buat service di Railway
1. **New Project → Deploy from GitHub repo → hexwatch**, pilih branch `main`.
2. `railway.json` sudah mengatur start `node server.js`, Node 20, healthcheck `/api/health`, dan restart otomatis kalau crash.
3. **Settings → Networking → Generate Domain**. Catat domainnya (mis. `hexwatch-production.up.railway.app`).

### 3. Isi Variables
Buka tab **Variables → Raw Editor**, tempel seluruh isi `.env.example`, lalu isi nilainya. Semua pengaturan penting ada di sana dan dikelompokkan:

| Grup | Isi |
|---|---|
| 1. Wajib | `SITE_URL` (domain dari langkah 2), `RPC_URL` (RPC privat), `HOLDER_SECRET` (`openssl rand -hex 32`) |
| 2. Branding | `BRAND_NAME`, `BRAND_SUB`, `SITE_TITLE`, `SITE_DESCRIPTION`, `OG_IMAGE` (gambar link preview X/Telegram) |
| 3. Token | `TOKEN_TICKER`, `TOKEN_CA`, `LAUNCHPAD_NAME`, `LAUNCHPAD_URL` |
| 4. Channel | `PROJECT_X`, `TELEGRAM_URL`, `WEBSITE_URL`, data developer, `DEV_WALLET`, `BURN_TX` |
| 5. AI | `AI_API_KEY` (opsional, gratis pakai Groq/Gemini), batas pemakaian |
| 6. Holder Pass | `HOLDER_TIERS`, `TELEGRAM_BOT_TOKEN`, `WATCH_FILE` |
| 7–9. Scanner, launchpad, threat | Biasanya biarkan default |

Variabel yang dikosongkan memakai default di kode. Setiap kali Variables diubah, Railway redeploy otomatis. Ganti token, link, atau teks brand cukup dari sini, tanpa push ulang.

### 4. Volume (supaya watchlist tidak hilang)
Klik service → **+ New → Volume**, mount path `/app/data`. Lalu set `WATCH_FILE=/app/data/watch.json`.

### 5. Cek
- Buka `/api/health`. Seharusnya `ok: true`, `scanner.lag` mendekati 0, `scanner.pools` naik, dan `hypeUsd` terisi. Kalau `scanner.lastError` menyebut range atau limit, turunkan `LOGS_MAX_RANGE` atau ganti ke RPC privat.
- Buka tab **Deployments → View Logs**. Baris yang diawali `⚠ config:` menunjukkan pengaturan yang masih perlu diisi.
- Tes link preview: tempel domain kamu di kolom tweet baru di X (tidak perlu dikirim). Gambar yang muncul adalah `public/og.jpg`.

### Ganti CA tanpa restart
Mengubah Variables di Railway selalu memicu redeploy. Untuk CA, link, dan teks brand, pakai halaman admin:
1. Sekali saja: set `ADMIN_TOKEN` di Variables (string acak min. 12 karakter) dan pastikan Volume `/app/data` + `WATCH_FILE=/app/data/watch.json` sudah ada.
2. Buka `https://domain-kamu/admin`, masukkan `ADMIN_TOKEN`, isi CA, klik **Save, no restart**.
3. CA langsung tampil di semua halaman yang sedang terbuka, Holder Pass langsung aktif, dan pengecekan peniruan ticker memakai CA baru. Nilainya disimpan di `/app/data/config.json`, jadi tetap ada setelah redeploy.

Nilai yang disimpan di admin mengalahkan Variables. Kosongkan kolomnya lalu simpan untuk kembali ke nilai dari Variables.

### Domain sendiri (opsional)
**Settings → Networking → Custom Domain**, ikuti petunjuk DNS-nya, lalu ganti `SITE_URL` ke domain baru.

## API publik (read-only)

| Endpoint | Isi |
|---|---|
| `GET /api/state` | Snapshot UI: stats, market, feed, token terbaru, top token, launchpad |
| `GET /api/stream` | SSE: `event` (launch, pool, migrate, whale, threat), `stats`, `market`, `scan` |
| `GET /api/tokens?pad=montra` | Launch terbaru, opsional per launchpad |
| `GET /api/top?by=vol24hUsd` | Top token (vol24hUsd, vol5mUsd, mcUsd, liqUsd) |
| `GET /api/token/{ca}` | Market live satu token (semua pool) |
| `GET /api/genesis/{ca}` | Genesis Certificate + threat scan lengkap |
| `GET /api/threat/{ca}` | Threat scan (`?fresh=1` untuk holder) |
| `GET /api/swaptest/{ca}?usd=50` | Simulasi round trip, semua call bisa direproduksi |
| `GET /api/cluster/{ca}` | Peta wallet terhubung |
| `GET /api/tx/{hash}` | Decode transaksi (fee dalam HYPE, transfer, launchpad yang dipanggil) |
| `GET /api/launchpads` | Semua launchpad + hook yang ditemukan otomatis, dengan statistik |
| `GET /api/radar`, `/api/daily`, `/api/market`, `/api/project`, `/api/kit/context` | Radar, laporan harian, ringkasan market, info token, Context Pack |
| `POST /api/ask` `{q, history}` | AI agent |

## Yang perlu diketahui

- **Alamat launchpad** berasal dari dokumen resmi (Ascend, Uniswap) dan registry komunitas publik (Bitquery, tool open-source Elysium). Verifikasi alamat penting di explorer sebelum mengandalkannya. Hook yang salah label tetap tertangkap lewat auto-discovery.
- **State disimpan di memori.** Feed, laporan harian, cache threat, dan volume hilang setiap redeploy. Untuk histori permanen, tambahkan Postgres (roadmap).
- **Explorer fallback** mengasumsikan API bergaya Blockscout di `elysium.kinetiq.xyz`. Kalau formatnya berbeda, scanner tetap jalan lewat RPC; hanya fallback holder dan cluster map yang terdampak.
- **Swap test untuk V3 milik launchpad** hanya jalan kalau quoter factory itu diketahui (BOXA, Kleos, ElysPump, StockiumSwap, Uniswap). Yang lain tercatat di *Not evaluated*.
- **Kleos** menutup situsnya pada 28 Nov 2026. Token-tokennya tetap dipantau.

## Jalankan lokal
```bash
node server.js          # http://localhost:8787
```
