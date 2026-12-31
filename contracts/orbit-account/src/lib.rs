#![no_std]
#![allow(deprecated)]
//! OrbitAccount: a policy smart account for AI agents and disbursement bots.
//!
//! Two kinds of signer can authorize this account:
//!
//! * **Agent** (Ed25519): may only call `transfer(from = this account, to, amount)`
//!   on the policy token, only to allow-listed recipients, and only within a
//!   per-transaction cap and a rolling-window cap. Anything else is rejected.
//! * **Owner** (hybrid Ed25519 + ML-DSA-44): may authorize anything, including
//!   changing the policy. Both signatures must verify, so the account stays safe
//!   if either scheme is broken. ML-DSA verification uses the Protocol 30 (Bell)
//!   host function.
//!
//! The agent may also **trade**: call `swap_exact_tokens_for_tokens` on an
//! owner-approved DEX router (Soroswap's interface), through owner-approved
//! assets only, with output paid back to this account, a short deadline and an
//! owner-set price floor. Buying counts against the same caps as payments.
//!
//! The agent can therefore spend small amounts on its own, while anything over
//! the caps needs the owner's quantum-safe approval.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Bytes, BytesN, Env, Map, TryFromVal, Vec,
};

/// ~30 days of ledgers at 5s per ledger, bumped on every use.
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 600_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AgentRevoked = 2,
    UnsupportedContext = 3,
    NotATransfer = 4,
    WrongToken = 5,
    WrongSource = 6,
    BadAmount = 7,
    RecipientNotAllowed = 8,
    OverPerTxCap = 9,
    OverPeriodCap = 10,
    BadPolicy = 11,
    OverRecipientCap = 12,
    AssetNotAllowed = 13,
    BadSwap = 14,
    BelowPriceFloor = 15,
}

/// Spending rules that apply to the agent signer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// The only token the agent may move.
    pub token: Address,
    /// Largest single transfer the agent may make.
    pub per_tx_cap: i128,
    /// Largest total the agent may move per window.
    pub period_cap: i128,
    /// Window length in seconds.
    pub period_secs: u64,
}

/// Running total for the current window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Window {
    pub start: u64,
    pub spent: i128,
}

/// Per-recipient disbursement rule. `period_cap == 0` means the recipient is
/// allowed but has no cap of its own beyond the account-wide policy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rule {
    /// Most this recipient may receive per policy window (0 = no extra cap).
    pub period_cap: i128,
    /// Received so far in the recipient's current window.
    pub spent: i128,
    /// Start of the recipient's current window (0 = none yet).
    pub start: u64,
}

/// Owner-set price floors for an asset the agent may trade against the policy
/// token. Both are the minimum output per 1e7 units of input (raw token units,
/// so 3_3333333 on a 7-decimal pair means "at least 3.3333333 out per 1 in").
/// 0 means no floor.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetRule {
    /// Buying this asset with the policy token.
    pub buy_min_out_e7: i128,
    /// Selling this asset back for the policy token.
    pub sell_min_out_e7: i128,
}

/// Owner approval: classical and post-quantum signatures over the same payload.
#[contracttype]
#[derive(Clone)]
pub struct OwnerSig {
    pub ed25519: BytesN<64>,
    pub ml_dsa_44: BytesN<2420>,
}

#[contracttype]
#[derive(Clone)]
pub enum Sig {
    Agent(BytesN<64>),
    Owner(OwnerSig),
}

#[contracttype]
enum Key {
    OwnerEd,
    OwnerPq,
    Agent,
    Policy,
    Window,
    Recipient(Address),
    Venue(Address),
    Asset(Address),
}

#[contract]
pub struct OrbitAccount;

#[contractimpl]
impl OrbitAccount {
    pub fn __constructor(
        env: Env,
        owner_ed25519: BytesN<32>,
        owner_ml_dsa_44: BytesN<1312>,
        agent_ed25519: BytesN<32>,
        policy: Policy,
    ) {
        check_policy(&policy).unwrap_or_else(|_| panic!("bad policy"));
        let s = env.storage().instance();
        s.set(&Key::OwnerEd, &owner_ed25519);
        s.set(&Key::OwnerPq, &owner_ml_dsa_44);
        s.set(&Key::Agent, &agent_ed25519);
        s.set(&Key::Policy, &policy);
        s.set(&Key::Window, &Window { start: 0, spent: 0 });
        bump(&env);
    }

    // ---- Admin: every call below needs the account's own auth, which the
    // ---- agent can never satisfy (see `check_agent`). Owner only.

    pub fn set_policy(env: Env, policy: Policy) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        check_policy(&policy)?;
        env.storage().instance().set(&Key::Policy, &policy);
        Ok(())
    }

    /// Allow-list a recipient. `period_cap` limits what this recipient can get
    /// per policy window (0 = only the account-wide caps apply). Calling it
    /// again for the same recipient updates the cap and keeps the running total.
    pub fn allow_recipient(env: Env, to: Address, period_cap: i128) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        if period_cap < 0 {
            return Err(Error::BadPolicy);
        }
        let k = Key::Recipient(to.clone());
        let mut rule: Rule = env
            .storage()
            .persistent()
            .get(&k)
            .unwrap_or(Rule { period_cap: 0, spent: 0, start: 0 });
        rule.period_cap = period_cap;
        env.storage().persistent().set(&k, &rule);
        env.storage()
            .persistent()
            .extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((symbol_short!("allow"), to), period_cap);
        Ok(())
    }

    pub fn revoke_recipient(env: Env, to: Address) {
        env.current_contract_address().require_auth();
        env.storage().persistent().remove(&Key::Recipient(to.clone()));
        env.events().publish((symbol_short!("allow"), to), -1i128);
    }

    /// Approve a DEX router (Soroswap-style `swap_exact_tokens_for_tokens`).
    pub fn allow_venue(env: Env, router: Address) {
        env.current_contract_address().require_auth();
        let k = Key::Venue(router);
        env.storage().persistent().set(&k, &true);
        env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn revoke_venue(env: Env, router: Address) {
        env.current_contract_address().require_auth();
        env.storage().persistent().remove(&Key::Venue(router));
    }

    /// Approve an asset the agent may trade against the policy token, with
    /// price floors (see `AssetRule`).
    pub fn allow_asset(env: Env, token: Address, rule: AssetRule) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        if rule.buy_min_out_e7 < 0 || rule.sell_min_out_e7 < 0 {
            return Err(Error::BadPolicy);
        }
        let k = Key::Asset(token);
        env.storage().persistent().set(&k, &rule);
        env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    pub fn revoke_asset(env: Env, token: Address) {
        env.current_contract_address().require_auth();
        env.storage().persistent().remove(&Key::Asset(token));
    }

    pub fn is_venue(env: Env, router: Address) -> bool {
        env.storage().persistent().has(&Key::Venue(router))
    }

    pub fn asset(env: Env, token: Address) -> Option<AssetRule> {
        env.storage().persistent().get(&Key::Asset(token))
    }

    pub fn set_agent(env: Env, agent_ed25519: BytesN<32>) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&Key::Agent, &agent_ed25519);
    }

    /// Kill switch: the agent can no longer authorize anything.
    pub fn revoke_agent(env: Env) {
        env.current_contract_address().require_auth();
        env.storage().instance().remove(&Key::Agent);
        env.events().publish((symbol_short!("revoked"),), true);
    }

    pub fn rotate_owner(env: Env, owner_ed25519: BytesN<32>, owner_ml_dsa_44: BytesN<1312>) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&Key::OwnerEd, &owner_ed25519);
        env.storage().instance().set(&Key::OwnerPq, &owner_ml_dsa_44);
    }

    // ---- Views

    pub fn policy(env: Env) -> Policy {
        env.storage().instance().get(&Key::Policy).unwrap()
    }

    pub fn is_allowed(env: Env, to: Address) -> bool {
        env.storage().persistent().has(&Key::Recipient(to))
    }

    /// The recipient's rule, with `spent` reflecting the current window.
    pub fn recipient(env: Env, to: Address) -> Option<Rule> {
        let p: Policy = env.storage().instance().get(&Key::Policy).unwrap();
        let rule: Rule = env.storage().persistent().get(&Key::Recipient(to))?;
        Some(rolled(&env, &p, rule))
    }

    /// False once the agent has been revoked.
    pub fn agent_active(env: Env) -> bool {
        env.storage().instance().has(&Key::Agent)
    }

    /// How much the agent can still move in the current window.
    pub fn remaining(env: Env) -> i128 {
        let p: Policy = env.storage().instance().get(&Key::Policy).unwrap();
        let w = current_window(&env, &p);
        p.period_cap - w.spent
    }
}

fn check_policy(p: &Policy) -> Result<(), Error> {
    if p.per_tx_cap <= 0 || p.period_cap < p.per_tx_cap || p.period_secs == 0 {
        return Err(Error::BadPolicy);
    }
    Ok(())
}

fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// The stored window, or a fresh one if it has expired.
fn current_window(env: &Env, p: &Policy) -> Window {
    let now = env.ledger().timestamp();
    let w: Window = env
        .storage()
        .instance()
        .get(&Key::Window)
        .unwrap_or(Window { start: 0, spent: 0 });
    if w.start == 0 || now >= w.start.saturating_add(p.period_secs) {
        Window { start: now, spent: 0 }
    } else {
        w
    }
}

/// A rule with its window rolled forward if it has expired.
fn rolled(env: &Env, p: &Policy, mut rule: Rule) -> Rule {
    let now = env.ledger().timestamp();
    if rule.start == 0 || now >= rule.start.saturating_add(p.period_secs) {
        rule.start = now;
        rule.spent = 0;
    }
    rule
}

#[contractimpl]
impl CustomAccountInterface for OrbitAccount {
    type Signature = Sig;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Sig,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let payload: Bytes = signature_payload.to_bytes().into();
        let s = env.storage().instance();
        bump(&env);

        match signature {
            Sig::Owner(sig) => {
                let ed: BytesN<32> = s.get(&Key::OwnerEd).ok_or(Error::NotInitialized)?;
                let pq: BytesN<1312> = s.get(&Key::OwnerPq).ok_or(Error::NotInitialized)?;
                // Both must verify. The host panics on failure.
                env.crypto().ed25519_verify(&ed, &payload, &sig.ed25519);
                env.crypto()
                    .ml_dsa_44_verify(&pq, &payload, &sig.ml_dsa_44, &Bytes::new(&env));
                Ok(())
            }
            Sig::Agent(sig) => {
                let agent: BytesN<32> = s.get(&Key::Agent).ok_or(Error::AgentRevoked)?;
                env.crypto().ed25519_verify(&agent, &payload, &sig);
                let policy: Policy = s.get(&Key::Policy).ok_or(Error::NotInitialized)?;
                check_agent(&env, &policy, &auth_contexts)
            }
        }
    }
}

/// Longest a swap deadline may be in the future.
const MAX_DEADLINE_SECS: u64 = 3600;

/// Enforce the policy on everything the agent is trying to authorize.
fn check_agent(env: &Env, policy: &Policy, contexts: &Vec<Context>) -> Result<(), Error> {
    let me = env.current_contract_address();
    let mut window = current_window(env, policy);
    // Recipient rules touched by this call, written only if everything passes.
    let mut touched: Map<Address, Rule> = Map::new(env);
    // Input a swap is allowed to pull from this account: (token, amount left).
    let mut pull: Option<(Address, i128)> = None;

    for ctx in contexts.iter() {
        let c = match ctx {
            Context::Contract(c) => c,
            _ => return Err(Error::UnsupportedContext),
        };

        // 1. A trade on an approved venue.
        if env.storage().persistent().has(&Key::Venue(c.contract.clone())) {
            let (token, amount, counts) = check_swap(env, policy, &me, &c.fn_name, &c.args)?;
            if counts {
                if amount > policy.per_tx_cap {
                    return Err(Error::OverPerTxCap);
                }
                let total = window.spent.checked_add(amount).ok_or(Error::BadAmount)?;
                if total > policy.period_cap {
                    return Err(Error::OverPeriodCap);
                }
                window.spent = total;
            }
            pull = Some((token, amount));
            continue;
        }

        // 2. The input transfer a swap performs on this account's behalf.
        if let Some((token, left)) = pull.clone() {
            if c.contract == token && c.fn_name == symbol_short!("transfer") && c.args.len() == 3 {
                let from = Address::try_from_val(env, &c.args.get_unchecked(0));
                let amt = i128::try_from_val(env, &c.args.get_unchecked(2));
                if let (Ok(from), Ok(amt)) = (from, amt) {
                    if from == me && amt > 0 && amt <= left {
                        pull = Some((token, left - amt));
                        continue;
                    }
                }
            }
        }

        // 3. Otherwise it must be a plain payment of the policy token.
        // Includes calls back into this account, so the agent can never
        // reach the admin functions.
        if c.contract != policy.token {
            return Err(Error::WrongToken);
        }
        if c.fn_name != symbol_short!("transfer") || c.args.len() != 3 {
            return Err(Error::NotATransfer);
        }
        let from = Address::try_from_val(env, &c.args.get_unchecked(0))
            .map_err(|_| Error::WrongSource)?;
        let to = Address::try_from_val(env, &c.args.get_unchecked(1))
            .map_err(|_| Error::RecipientNotAllowed)?;
        let amount = i128::try_from_val(env, &c.args.get_unchecked(2))
            .map_err(|_| Error::BadAmount)?;

        if from != me {
            return Err(Error::WrongSource);
        }
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        let stored: Rule = env
            .storage()
            .persistent()
            .get(&Key::Recipient(to.clone()))
            .ok_or(Error::RecipientNotAllowed)?;
        if amount > policy.per_tx_cap {
            return Err(Error::OverPerTxCap);
        }
        let new_total = window.spent.checked_add(amount).ok_or(Error::BadAmount)?;
        if new_total > policy.period_cap {
            return Err(Error::OverPeriodCap);
        }
        let mut rule = match touched.get(to.clone()) {
            Some(r) => r,
            None => rolled(env, policy, stored),
        };
        let rule_total = rule.spent.checked_add(amount).ok_or(Error::BadAmount)?;
        if rule.period_cap > 0 && rule_total > rule.period_cap {
            return Err(Error::OverRecipientCap);
        }
        rule.spent = rule_total;
        touched.set(to, rule);
        window.spent = new_total;
    }

    for (to, rule) in touched.iter() {
        env.storage().persistent().set(&Key::Recipient(to), &rule);
    }
    env.storage().instance().set(&Key::Window, &window);
    Ok(())
}

/// Validate a `swap_exact_tokens_for_tokens(amount_in, amount_out_min, path, to, deadline)`
/// call. Returns (input token, input amount, whether it counts against the caps).
/// Buying with the policy token counts; selling an asset back for it does not,
/// because the value stays in the account.
fn check_swap(
    env: &Env,
    policy: &Policy,
    me: &Address,
    fn_name: &soroban_sdk::Symbol,
    args: &Vec<soroban_sdk::Val>,
) -> Result<(Address, i128, bool), Error> {
    if *fn_name != soroban_sdk::Symbol::new(env, "swap_exact_tokens_for_tokens") || args.len() != 5 {
        return Err(Error::NotATransfer);
    }
    let amount_in = i128::try_from_val(env, &args.get_unchecked(0)).map_err(|_| Error::BadSwap)?;
    let out_min = i128::try_from_val(env, &args.get_unchecked(1)).map_err(|_| Error::BadSwap)?;
    let path = Vec::<Address>::try_from_val(env, &args.get_unchecked(2)).map_err(|_| Error::BadSwap)?;
    let to = Address::try_from_val(env, &args.get_unchecked(3)).map_err(|_| Error::BadSwap)?;
    let deadline = u64::try_from_val(env, &args.get_unchecked(4)).map_err(|_| Error::BadSwap)?;

    if amount_in <= 0 || out_min <= 0 || path.len() < 2 || path.len() > 4 || to != *me {
        return Err(Error::BadSwap);
    }
    let now = env.ledger().timestamp();
    if deadline <= now || deadline > now.saturating_add(MAX_DEADLINE_SECS) {
        return Err(Error::BadSwap);
    }

    let first = path.get_unchecked(0);
    let last = path.get_unchecked(path.len() - 1);
    // Every hop must be the policy token or an approved asset.
    for t in path.iter() {
        if t != policy.token && !env.storage().persistent().has(&Key::Asset(t.clone())) {
            return Err(Error::AssetNotAllowed);
        }
    }
    let buying = first == policy.token;
    let selling = last == policy.token;
    if buying == selling {
        return Err(Error::BadSwap); // must go from the policy token to an asset, or back
    }
    let asset: AssetRule = env
        .storage()
        .persistent()
        .get(&Key::Asset(if buying { last } else { first.clone() }))
        .ok_or(Error::AssetNotAllowed)?;
    let floor = if buying { asset.buy_min_out_e7 } else { asset.sell_min_out_e7 };
    // out_min / amount_in >= floor / 1e7, without dividing.
    if floor > 0 {
        let lhs = out_min.checked_mul(10_000_000).ok_or(Error::BadSwap)?;
        let rhs = amount_in.checked_mul(floor).ok_or(Error::BadSwap)?;
        if lhs < rhs {
            return Err(Error::BelowPriceFloor);
        }
    }
    Ok((first, amount_in, buying))
}

#[cfg(test)]
mod test;
