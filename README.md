# Orbit

**A spend-limited, quantum-safe wallet for AI agents.** Your agent gets a hard budget enforced by a Soroban
smart account. Only your own hybrid Ed25519 + ML-DSA-44 signature can go past it.

Built for Stellar Hacks: Full Orbit. Stellar testnet.

## The problem

Agents that pay for things need a key. If that key is a normal wallet key, a prompt injection or a leaked
server secret drains the wallet. Spending limits kept in the agent's own code, or in a custodian's database,
only hold while that software behaves.

## What Orbit does

The limits live in the account contract's `__check_auth`, so the network enforces them.

| Who | Key | Can do |
|---|---|---|
| **Agent** | Ed25519 | `transfer` the policy token from the account to **allow-listed recipients**, at most the per-payment cap, the rolling-window cap and the optional per-recipient cap. Nothing else, including the account's own admin functions. |
| **Owner** | Ed25519 **and** ML-DSA-44 | Everything: bigger payments, recipients, caps, keys, revoke the agent. |

- A rejected call changes no state, so failed attempts never eat budget.
- Owner approval needs **both** signatures over the same payload, using Protocol 30's ML-DSA host function (CAP-87). A quantum computer that breaks Ed25519 still cannot move more than the agent's budget, because the owner path also needs the ML-DSA signature.
- `revoke_agent` is the kill switch.

## Proof it works (what judges can check)

| Judging criterion | Evidence |
|---|---|
| **Working product** | `npm run e2e` (in `scripts/`) deploys a fresh account to testnet and runs every rule on-chain. CI runs it on every push and writes [`DEPLOYMENTS.md`](DEPLOYMENTS.md) with transaction hashes and explorer links. |
| **Innovation** | Hybrid classical + post-quantum owner approval verified inside a custom account, plus budget enforcement for the agent key. |
| **Market fit** | Any agent that pays: API calls, tool purchases, payroll bots, subscriptions. |
| **Code quality** | `cargo test` (31 tests incl. forged signatures), `cargo clippy -D warnings`, JS tests, CI on every push, [threat model](THREAT_MODEL.md). |

## Run it

```bash
cargo test                                   # contract tests
cd scripts && npm ci && npm test             # client, signing, encoding tests
npm run e2e                                  # deploy to testnet and run the proof (needs the Stellar CLI)
```

Manual flow:

```bash
cd scripts && node orbit.mjs keygen          # prints three hex keys
OWNER_ED=... OWNER_PQ=... AGENT_ED=... ./deploy.sh
export SOURCE_SECRET=S... ACCOUNT_ID=C...    # fee payer, deployed account
node orbit.mjs allow G...RECIPIENT           # owner signs (Ed25519 + ML-DSA-44)
node orbit.mjs pay   G...RECIPIENT 400000000 # agent pays 40 units (7 decimals)
node orbit.mjs revoke-agent
```

## Give an agent the wallet (MCP)

`scripts/mcp/server.mjs` is an MCP server with two tools, `orbit_budget` and `orbit_pay`. It loads **only the
agent key**; the owner keys never touch it. When the contract refuses a payment, the refusal comes back to the
agent as a tool result telling it to ask the human.

```json
{ "mcpServers": { "orbit": { "command": "node", "args": ["scripts/mcp/server.mjs"],
  "env": { "ACCOUNT_ID": "C...", "AGENT_SECRET": "S...", "SOURCE_SECRET": "S..." } } } }
```

`npm run agent-demo` (in `scripts/`) drives the server over stdio with a **scripted** agent, not an LLM, so you
can see the protocol and a refusal. With `ORBIT_MOCK=1` it uses an in-memory stand-in and needs no network;
without it, it spends from your deployed account. Mock mode is not the contract.

## Repository

| Path | What |
|---|---|
| `contracts/orbit-account` | The account contract and its tests |
| `scripts/lib/client.mjs` | Builds, signs and submits custom auth entries (Node and browser) |
| `scripts/e2e.mjs` | The on-chain proof |
| `scripts/orbit.mjs` | CLI |
| `scripts/mcp/` | MCP server for agents and a scripted demo client |
| `web/` | Simulator app: try the rules in a browser. It is a simulator, not the contract |

## Experimental extras (not part of what we claim)

The repo also contains a policy-guarded DEX swap path, a CCTP funding script and a remittance demo in the
web app. They are **untested against live infrastructure** and should be treated as prototypes: the swap rules
assume a Soroswap-style router authorization tree that has only been checked against hand-built test trees.

## Honest status

- Verified locally: contract tests, clippy, JS tests, the simulator UI.
- The testnet proof is produced by `npm run e2e` and recorded in `DEPLOYMENTS.md` only once it has actually run. If that file is absent, no run has been recorded.
- Unaudited. The `ml-dsa` crate used in tests is unaudited.
- See [THREAT_MODEL.md](THREAT_MODEL.md) for what Orbit does and does not protect against.
