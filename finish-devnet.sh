#!/usr/bin/env bash
# After the deployer (wTag3h…) has >= 3 devnet SOL: deploy, seed, start keeper + demo traders,
# publish the web app to GitHub Pages, set the backup-keeper secret, and record the demo video on devnet.
set -euo pipefail
source /workspace/solperps/env.sh
cd "$(dirname "$0")"
RPC=https://api.devnet.solana.com
./deploy-devnet.sh
# long-running crankers on the box
pgrep -f "scripts/keeper.ts" >/dev/null || (RPC_URL=$RPC nohup npx tsx scripts/keeper.ts > /workspace/solperps/keeper.log 2>&1 &)
pgrep -f "scripts/demo-traders.ts" >/dev/null || (RPC_URL=$RPC SLEEP_SECS=900 nohup npx tsx scripts/demo-traders.ts > /workspace/solperps/traders.log 2>&1 &)
# backup keeper via GitHub Actions (devnet-only key)
gh secret set KEEPER_KEYPAIR -R Nughair/swing-perps < ~/solperps-keys/keeper.json
gh workflow enable keeper-backup -R Nughair/swing-perps || true
# web -> gh-pages
(cd web && npx vite build >/dev/null)
rm -rf /tmp/swing-pages && cp -r web/dist /tmp/swing-pages && touch /tmp/swing-pages/.nojekyll
(cd /tmp/swing-pages && git init -q && git checkout -q -b gh-pages && git add -A && \
  git -c user.name=nughair -c user.email=nughair@users.noreply.github.com commit -qm "deploy web app" && \
  git push -qf https://github.com/Nughair/swing-perps.git gh-pages)
gh api repos/Nughair/swing-perps/pages -X POST -f "source[branch]=gh-pages" -f "source[path]=/" >/dev/null 2>&1 || true
git add -A && git -c user.name=nughair -c user.email=nughair@users.noreply.github.com commit -qm "devnet deployment config" || true
git push -q origin main
echo "Pages: https://nughair.github.io/swing-perps/"
for i in $(seq 1 40); do curl -sf https://nughair.github.io/swing-perps/ >/dev/null && break; sleep 10; done
# demo video on devnet (burner funded from deployer)
(cd /workspace/solperps/tools && URL="https://nughair.github.io/swing-perps/?burner=1" \
  FUND_CMD="bash -lc 'source /workspace/solperps/env.sh; solana transfer -ud -k ~/solperps-keys/deployer.json --allow-unfunded-recipient PUB 0.05 >/dev/null'" \
  node record.mjs) || echo "video recording failed; retry tools/record.mjs once Pages is live"
# publish the video as a release asset
[ -f /workspace/solperps/video/swing-demo.mp4 ] && gh release create demo-v1 /workspace/solperps/video/swing-demo.mp4 -R Nughair/swing-perps \
  --title "Swing demo video (devnet)" --notes "90-second captioned product demo recorded on Solana devnet." || true
echo "ALL DONE"
