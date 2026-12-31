# Threat model

## Protects against
- **Compromised or prompt-injected agent.** The agent key can only `transfer` the policy token from the account to allow-listed recipients within the per-payment, rolling-window and per-recipient caps. It cannot call the account's admin functions, change its own limits, or move other tokens.
- **Leaked agent key.** Same limits; the owner revokes it with one signed call.
- **Classical-key break (e.g. Ed25519 forged by a quantum computer).** Owner actions need a valid ML-DSA-44 signature as well, so forging Ed25519 alone does not unlock owner power. The agent key is Ed25519 only, so a break there still leaves the attacker inside the agent's budget.
- **Budget griefing.** Failed batches write nothing, so rejected calls do not consume allowance.

## Does not protect against
- **Loss of the owner keys.** There is no recovery module. `rotate_owner` needs the current owner.
- **A malicious allow-listed recipient.** Orbit limits where and how much, not whether a payee is honest.
- **Spending up to the cap.** An agent can legitimately spend its whole budget on a bad purchase.
- **A break in ML-DSA-44 or the host function.** The owner path then falls back to Ed25519 strength.
- **Bugs.** The contract and the `ml-dsa` test dependency are unaudited.

## Assumptions
- The fee payer is a separate classic account. It can pay fees and censor transactions but cannot authorize spending.
- Auth entries expire after about 100 ledgers, which limits replay of a signed entry; Soroban nonces prevent reuse.
