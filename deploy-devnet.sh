#!/usr/bin/env bash
# One-shot devnet deploy: program -> config/markets/LP -> web config. Needs ~2.6 devnet SOL on the deployer.
set -euo pipefail
source /workspace/solperps/env.sh
cd "$(dirname "$0")"
K=~/solperps-keys
RPC=${RPC_URL:-https://api.devnet.solana.com}
BAL=$(solana balance -u "$RPC" -k $K/deployer.json | awk '{print $1}')
echo "deployer balance: $BAL SOL"
anchor build >/dev/null
cp target/idl/swing.json sdk/swing.idl.json; cp target/types/swing.ts sdk/swing.types.ts
if ! solana program show -u "$RPC" EqENPkUxF9Fw3fTCiuL9bVT6Nk6x5ESHviEBAWezgCYr >/dev/null 2>&1; then
  solana program deploy -u "$RPC" -k $K/deployer.json --program-id $K/swing-program.json \
    --with-compute-unit-price 2000 --max-sign-attempts 30 target/deploy/swing.so
else
  echo "program already deployed (upgrade with: solana program deploy ... same args)"
fi
KEEPER=$(solana-keygen pubkey $K/keeper.json)
KB=$(solana balance -u "$RPC" $KEEPER | awk '{print $1}')
python3 -c "import sys; sys.exit(0 if float('$KB')>=0.05 else 1)" || solana transfer -u "$RPC" -k $K/deployer.json --allow-unfunded-recipient $KEEPER 0.15
RPC_URL=$RPC SEED_LP=${SEED_LP:-50000} npx tsx scripts/bootstrap.ts
RPC_URL=$RPC npx tsx scripts/keeper.ts --once
echo "done. start keeper:  RPC_URL=$RPC nohup npx tsx scripts/keeper.ts > /workspace/solperps/keeper.log 2>&1 &"
