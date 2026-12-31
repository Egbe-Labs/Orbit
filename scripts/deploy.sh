#!/usr/bin/env bash
# Build, deploy, and configure OrbitAccount on testnet. Needs the Stellar CLI
# (https://developers.stellar.org/docs/tools/cli) and a funded identity.
#
#   stellar keys generate deployer --network testnet --fund
#   (cd scripts && npm i && node orbit.mjs keygen)     # prints the three hex keys
#   OWNER_ED=... OWNER_PQ=... AGENT_ED=... ./scripts/deploy.sh
set -euo pipefail
: "${OWNER_ED:?}" "${OWNER_PQ:?}" "${AGENT_ED:?}"
SRC="${SRC:-deployer}"
NET="${NET:-testnet}"
PER_TX="${PER_TX:-1000000000}"      # 100 XLM in stroops
PERIOD_CAP="${PERIOD_CAP:-2500000000}"
PERIOD_SECS="${PERIOD_SECS:-86400}"

TOKEN_ID="${TOKEN_ID:-$(stellar contract id asset --asset native --network "$NET")}"
stellar contract build
WASM=target/wasm32v1-none/release/orbit_account.wasm

ACCOUNT_ID=$(stellar contract deploy --wasm "$WASM" --source "$SRC" --network "$NET" -- \
  --owner_ed25519 "$OWNER_ED" --owner_ml_dsa_44 "$OWNER_PQ" --agent_ed25519 "$AGENT_ED" \
  --policy "{\"token\":\"$TOKEN_ID\",\"per_tx_cap\":\"$PER_TX\",\"period_cap\":\"$PERIOD_CAP\",\"period_secs\":$PERIOD_SECS}")

echo "ACCOUNT_ID=$ACCOUNT_ID"
echo "TOKEN_ID=$TOKEN_ID"
echo "Fund the account, e.g.:"
echo "  stellar contract invoke --id $TOKEN_ID --source $SRC --network $NET -- transfer --from \$(stellar keys address $SRC) --to $ACCOUNT_ID --amount 5000000000"
