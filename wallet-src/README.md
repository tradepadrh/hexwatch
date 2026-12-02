# Wallet bundle

`public/vendor/wallet/` is built from `wallet.js` here with @wagmi/core, @wagmi/connectors and viem.
It is committed so Railway needs no build step. To rebuild after changing `wallet.js`:

```bash
cd wallet-src
npm install @wagmi/core @wagmi/connectors viem @walletconnect/ethereum-provider @coinbase/wallet-sdk esbuild
npx esbuild wallet.js --bundle --format=esm --splitting --outdir=../public/vendor/wallet --minify \
  --platform=browser --target=es2020 --define:process.env.NODE_ENV='"production"' --define:global=globalThis --legal-comments=none
```
