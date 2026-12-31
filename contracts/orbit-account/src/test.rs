extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey as EdKey};
use ml_dsa::{Keypair, MlDsa44, Signer as PqSigner, SigningKey as PqKey};
use soroban_sdk::{
    auth::ContractContext,
    testutils::{Address as _, Ledger},
    vec, Env, IntoVal, Symbol, Val,
};

const NOW: u64 = 1_000_000;
const PER_TX: i128 = 100;
const PERIOD: i128 = 250;
const WINDOW_SECS: u64 = 3600;

struct Fixture {
    env: Env,
    account: Address,
    token: Address,
    friend: Address,
    owner_ed: EdKey,
    owner_pq: PqKey<MlDsa44>,
    agent: EdKey,
}

fn pq_key(seed: u8) -> PqKey<MlDsa44> {
    let seed = ml_dsa::Seed::try_from([seed; 32].as_slice()).unwrap();
    PqKey::<MlDsa44>::from_seed(&seed)
}

fn setup() -> Fixture {
    let env = Env::default();
    env.ledger().set_timestamp(1_000_000);

    let owner_ed = EdKey::from_bytes(&[1; 32]);
    let owner_pq = pq_key(2);
    let agent = EdKey::from_bytes(&[3; 32]);
    let token = Address::generate(&env);
    let friend = Address::generate(&env);

    let pq_pub: [u8; 1312] = owner_pq
        .verifying_key()
        .encode()
        .as_slice()
        .try_into()
        .unwrap();

    let policy = Policy {
        token: token.clone(),
        per_tx_cap: PER_TX,
        period_cap: PERIOD,
        period_secs: WINDOW_SECS,
    };
    let account = env.register(
        OrbitAccount,
        (
            BytesN::from_array(&env, &owner_ed.verifying_key().to_bytes()),
            BytesN::from_array(&env, &pq_pub),
            BytesN::from_array(&env, &agent.verifying_key().to_bytes()),
            policy,
        ),
    );
    // Allow-list the recipient as the account itself would (owner action).
    env.as_contract(&account, || {
        let k = Key::Recipient(friend.clone());
        env.storage()
            .persistent()
            .set(&k, &Rule { period_cap: 0, spent: 0, start: 0 });
    });

    Fixture { env, account, token, friend, owner_ed, owner_pq, agent }
}

fn payload(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[9; 32])
}

fn agent_sig(f: &Fixture, key: &EdKey) -> Sig {
    let sig = key.sign(&payload(&f.env).to_array()).to_bytes();
    Sig::Agent(BytesN::from_array(&f.env, &sig))
}

fn owner_sig(f: &Fixture, pq: &PqKey<MlDsa44>) -> Sig {
    let p = payload(&f.env).to_array();
    let ed = f.owner_ed.sign(&p).to_bytes();
    let pq_sig: [u8; 2420] = pq
        .sign(&p)
        .encode()
        .as_slice()
        .try_into()
        .unwrap();
    Sig::Owner(OwnerSig {
        ed25519: BytesN::from_array(&f.env, &ed),
        ml_dsa_44: BytesN::from_array(&f.env, &pq_sig),
    })
}

fn call(f: &Fixture, contract: &Address, name: &str, args: soroban_sdk::Vec<Val>) -> Context {
    Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(&f.env, name),
        args,
    })
}

fn transfer(f: &Fixture, to: &Address, amount: i128) -> Context {
    call(
        f,
        &f.token,
        "transfer",
        vec![
            &f.env,
            f.account.to_val(),
            to.to_val(),
            amount.into_val(&f.env),
        ],
    )
}

fn check(
    f: &Fixture,
    sig: Sig,
    ctxs: soroban_sdk::Vec<Context>,
) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    f.env
        .try_invoke_contract_check_auth::<Error>(&f.account, &payload(&f.env), sig.into_val(&f.env), &ctxs)
}

#[test]
fn agent_can_pay_allowlisted_recipient_within_caps() {
    let f = setup();
    let ctx = vec![&f.env, transfer(&f, &f.friend, 100)];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Ok(()));
    let client = OrbitAccountClient::new(&f.env, &f.account);
    assert_eq!(client.remaining(), PERIOD - 100);
}

#[test]
fn agent_over_per_tx_cap_is_rejected() {
    let f = setup();
    let ctx = vec![&f.env, transfer(&f, &f.friend, PER_TX + 1)];
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), ctx),
        Err(Ok(Error::OverPerTxCap))
    );
}

#[test]
fn agent_period_cap_accumulates_then_resets() {
    let f = setup();
    let sig = || agent_sig(&f, &f.agent);
    // 100 + 100 + 50 = 250, exactly the cap.
    for amt in [100, 100, 50] {
        let ctx = vec![&f.env, transfer(&f, &f.friend, amt)];
        assert_eq!(check(&f, sig(), ctx), Ok(()));
    }
    let ctx = vec![&f.env, transfer(&f, &f.friend, 1)];
    assert_eq!(check(&f, sig(), ctx), Err(Ok(Error::OverPeriodCap)));

    // A new window opens after period_secs.
    f.env.ledger().set_timestamp(1_000_000 + WINDOW_SECS + 1);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 100)];
    assert_eq!(check(&f, sig(), ctx), Ok(()));
}

#[test]
fn rejected_batch_does_not_consume_budget() {
    let f = setup();
    // Second transfer is over the per-tx cap, so the whole call fails.
    let ctx = vec![
        &f.env,
        transfer(&f, &f.friend, 100),
        transfer(&f, &f.friend, PER_TX + 1),
    ];
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), ctx),
        Err(Ok(Error::OverPerTxCap))
    );
    let client = OrbitAccountClient::new(&f.env, &f.account);
    assert_eq!(client.remaining(), PERIOD);
}

#[test]
fn agent_cannot_pay_unknown_recipient() {
    let f = setup();
    let stranger = Address::generate(&f.env);
    let ctx = vec![&f.env, transfer(&f, &stranger, 10)];
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), ctx),
        Err(Ok(Error::RecipientNotAllowed))
    );
}

#[test]
fn agent_cannot_move_a_different_token_or_call_other_functions() {
    let f = setup();
    let other = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        call(&f, &other, "transfer", vec![&f.env, f.account.to_val(), f.friend.to_val(), 1i128.into_val(&f.env)]),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::WrongToken)));

    let ctx = vec![
        &f.env,
        call(&f, &f.token, "approve", vec![&f.env, f.account.to_val(), f.friend.to_val(), 1i128.into_val(&f.env)]),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::NotATransfer)));
}

#[test]
fn agent_cannot_reach_admin_functions() {
    let f = setup();
    // Admin calls target the account itself, never the policy token.
    let ctx = vec![
        &f.env,
        call(&f, &f.account, "allow_recipient", vec![&f.env, f.friend.to_val(), 0i128.into_val(&f.env)]),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::WrongToken)));
}

#[test]
fn agent_cannot_spend_from_someone_elses_account() {
    let f = setup();
    let victim = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        call(&f, &f.token, "transfer", vec![&f.env, victim.to_val(), f.friend.to_val(), 5i128.into_val(&f.env)]),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::WrongSource)));
}

#[test]
fn bad_amounts_are_rejected() {
    let f = setup();
    for amt in [0i128, -5] {
        let ctx = vec![&f.env, transfer(&f, &f.friend, amt)];
        assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::BadAmount)));
    }
}

#[test]
fn wrong_agent_key_fails() {
    let f = setup();
    let imposter = EdKey::from_bytes(&[77; 32]);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 1)];
    assert!(check(&f, agent_sig(&f, &imposter), ctx).is_err());
}

#[test]
fn owner_with_both_signatures_can_do_anything() {
    let f = setup();
    // Far above both caps, to a stranger, and an admin call.
    let stranger = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        transfer(&f, &stranger, 1_000_000),
        call(&f, &f.account, "revoke_agent", vec![&f.env]),
    ];
    assert_eq!(check(&f, owner_sig(&f, &f.owner_pq), ctx), Ok(()));
}

#[test]
fn owner_needs_a_valid_post_quantum_signature() {
    let f = setup();
    let ctx = vec![&f.env, transfer(&f, &f.friend, 1_000_000)];
    // Valid Ed25519, but the ML-DSA signature is from a different key.
    let forged = owner_sig(&f, &pq_key(99));
    assert!(check(&f, forged, ctx).is_err());
}

#[test]
fn owner_needs_a_valid_classical_signature() {
    let f = setup();
    let ctx = vec![&f.env, transfer(&f, &f.friend, 1_000_000)];
    let Sig::Owner(good) = owner_sig(&f, &f.owner_pq) else { unreachable!() };
    let bad_ed = EdKey::from_bytes(&[55; 32]).sign(&payload(&f.env).to_array()).to_bytes();
    let forged = Sig::Owner(OwnerSig {
        ed25519: BytesN::from_array(&f.env, &bad_ed),
        ml_dsa_44: good.ml_dsa_44,
    });
    assert!(check(&f, forged, ctx).is_err());
}

#[test]
fn revoked_agent_is_locked_out() {
    let f = setup();
    f.env.as_contract(&f.account, || {
        f.env.storage().instance().remove(&Key::Agent);
    });
    assert!(!OrbitAccountClient::new(&f.env, &f.account).agent_active());
    let ctx = vec![&f.env, transfer(&f, &f.friend, 1)];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::AgentRevoked)));
}

#[test]
fn admin_functions_work_with_mocked_owner_auth() {
    let f = setup();
    f.env.mock_all_auths_allowing_non_root_auth();
    let client = OrbitAccountClient::new(&f.env, &f.account);

    let newbie = Address::generate(&f.env);
    assert!(!client.is_allowed(&newbie));
    client.allow_recipient(&newbie, &0);
    assert!(client.is_allowed(&newbie));
    client.revoke_recipient(&newbie);
    assert!(!client.is_allowed(&newbie));

    let tighter = Policy { token: f.token.clone(), per_tx_cap: 10, period_cap: 20, period_secs: 60 };
    client.set_policy(&tighter);
    assert_eq!(client.policy(), tighter);

    let bad = Policy { token: f.token.clone(), per_tx_cap: 50, period_cap: 20, period_secs: 60 };
    assert!(client.try_set_policy(&bad).is_err());
}

/// A signature made by the JS client library (@noble/post-quantum, used by
/// scripts/) must verify with the on-chain host function. Fixture generated by
/// scripts/make-fixture.mjs.
#[test]
fn js_client_ml_dsa_signature_verifies_on_host() {
    let f = setup();
    let v: serde_json::Value =
        serde_json::from_str(include_str!("noble_fixture.json")).unwrap();
    let dec = |k: &str| hex::decode(v[k].as_str().unwrap()).unwrap();
    let pk: [u8; 1312] = dec("pk").try_into().unwrap();
    let sig: [u8; 2420] = dec("sig").try_into().unwrap();
    let msg = Bytes::from_slice(&f.env, &dec("msg"));
    f.env.crypto().ml_dsa_44_verify(
        &BytesN::from_array(&f.env, &pk),
        &msg,
        &BytesN::from_array(&f.env, &sig),
        &Bytes::new(&f.env),
    );
}

fn set_recipient_cap(f: &Fixture, to: &Address, cap: i128) {
    f.env.mock_all_auths_allowing_non_root_auth();
    OrbitAccountClient::new(&f.env, &f.account).allow_recipient(to, &cap);
}

#[test]
fn recipient_cap_limits_a_single_payee_even_when_account_budget_remains() {
    let f = setup();
    set_recipient_cap(&f, &f.friend, 150);
    let sig = || agent_sig(&f, &f.agent);

    let ctx = vec![&f.env, transfer(&f, &f.friend, 100)];
    assert_eq!(check(&f, sig(), ctx), Ok(()));
    // Account window has 150 left and per-tx is fine, but this payee has only 50 left.
    let ctx = vec![&f.env, transfer(&f, &f.friend, 60)];
    assert_eq!(check(&f, sig(), ctx), Err(Ok(Error::OverRecipientCap)));
    let ctx = vec![&f.env, transfer(&f, &f.friend, 50)];
    assert_eq!(check(&f, sig(), ctx), Ok(()));

    // Another payee is unaffected.
    let other = Address::generate(&f.env);
    set_recipient_cap(&f, &other, 0);
    let ctx = vec![&f.env, transfer(&f, &other, 100)];
    assert_eq!(check(&f, sig(), ctx), Ok(()));

    // The payee's cap resets with the window.
    f.env.ledger().set_timestamp(1_000_000 + WINDOW_SECS + 1);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 100)];
    assert_eq!(check(&f, sig(), ctx), Ok(()));
}

#[test]
fn recipient_cap_counts_every_transfer_in_one_batch() {
    let f = setup();
    set_recipient_cap(&f, &f.friend, 150);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 100), transfer(&f, &f.friend, 100)];
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), ctx),
        Err(Ok(Error::OverRecipientCap))
    );
    // Nothing was recorded for the failed batch.
    let client = OrbitAccountClient::new(&f.env, &f.account);
    assert_eq!(client.recipient(&f.friend).unwrap().spent, 0);
    assert_eq!(client.remaining(), PERIOD);
}

#[test]
fn updating_a_recipient_cap_keeps_the_running_total() {
    let f = setup();
    set_recipient_cap(&f, &f.friend, 200);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 100)];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Ok(()));
    set_recipient_cap(&f, &f.friend, 120);
    let client = OrbitAccountClient::new(&f.env, &f.account);
    assert_eq!(client.recipient(&f.friend).unwrap().spent, 100);
    let ctx = vec![&f.env, transfer(&f, &f.friend, 30)];
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), ctx),
        Err(Ok(Error::OverRecipientCap))
    );
}

// ---------------------------------------------------------------- swaps

struct Dex {
    router: Address,
    xlm: Address,
}

/// Approve a router and an asset (buy floor 3.0 out per 1 in, sell floor 0.3).
fn setup_dex(f: &Fixture) -> Dex {
    let router = Address::generate(&f.env);
    let xlm = Address::generate(&f.env);
    f.env.mock_all_auths_allowing_non_root_auth();
    let c = OrbitAccountClient::new(&f.env, &f.account);
    c.allow_venue(&router);
    c.allow_asset(&xlm, &AssetRule { buy_min_out_e7: 30_000_000, sell_min_out_e7: 3_000_000 });
    Dex { router, xlm }
}

fn swap_ctx(
    f: &Fixture,
    router: &Address,
    amount_in: i128,
    out_min: i128,
    path: &[&Address],
    to: &Address,
    deadline: u64,
) -> Context {
    let mut p = soroban_sdk::Vec::<Address>::new(&f.env);
    for a in path {
        p.push_back((*a).clone());
    }
    call(
        f,
        router,
        "swap_exact_tokens_for_tokens",
        vec![
            &f.env,
            amount_in.into_val(&f.env),
            out_min.into_val(&f.env),
            p.into_val(&f.env),
            to.to_val(),
            deadline.into_val(&f.env),
        ],
    )
}

/// The input transfer the router makes on the account's behalf.
fn leg(f: &Fixture, token: &Address, pair: &Address, amount: i128) -> Context {
    call(
        f,
        token,
        "transfer",
        vec![&f.env, f.account.to_val(), pair.to_val(), amount.into_val(&f.env)],
    )
}



fn buy(f: &Fixture, d: &Dex, amount_in: i128, out_min: i128) -> soroban_sdk::Vec<Context> {
    let pair = Address::generate(&f.env);
    vec![
        &f.env,
        swap_ctx(f, &d.router, amount_in, out_min, &[&f.token, &d.xlm], &f.account, NOW + 600),
        leg(f, &f.token, &pair, amount_in),
    ]
}

#[test]
fn agent_can_buy_an_approved_asset_within_caps_and_floor() {
    let f = setup();
    let d = setup_dex(&f);
    // 100 in, at least 300 out = exactly the 3.0 floor.
    assert_eq!(check(&f, agent_sig(&f, &f.agent), buy(&f, &d, 100, 300)), Ok(()));
    // Buying counts against the account-wide period cap.
    assert_eq!(OrbitAccountClient::new(&f.env, &f.account).remaining(), PERIOD - 100);
}

#[test]
fn buys_share_the_period_cap_with_payments() {
    let f = setup();
    let d = setup_dex(&f);
    let sig = || agent_sig(&f, &f.agent);
    assert_eq!(check(&f, sig(), buy(&f, &d, 100, 300)), Ok(()));
    assert_eq!(check(&f, sig(), vec![&f.env, transfer(&f, &f.friend, 100)]), Ok(()));
    assert_eq!(check(&f, sig(), buy(&f, &d, 100, 300)), Err(Ok(Error::OverPeriodCap)));
}

#[test]
fn buy_over_per_tx_cap_is_rejected() {
    let f = setup();
    let d = setup_dex(&f);
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), buy(&f, &d, PER_TX + 1, 10_000)),
        Err(Ok(Error::OverPerTxCap))
    );
}

#[test]
fn buy_below_the_owner_price_floor_is_rejected() {
    let f = setup();
    let d = setup_dex(&f);
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), buy(&f, &d, 100, 299)),
        Err(Ok(Error::BelowPriceFloor))
    );
    // Rejected swaps use no budget.
    assert_eq!(OrbitAccountClient::new(&f.env, &f.account).remaining(), PERIOD);
}

#[test]
fn swap_through_unapproved_router_or_asset_is_rejected() {
    let f = setup();
    let d = setup_dex(&f);
    let rogue_router = Address::generate(&f.env);
    let pair = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        swap_ctx(&f, &rogue_router, 10, 30, &[&f.token, &d.xlm], &f.account, NOW + 600),
        leg(&f, &f.token, &pair, 10),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::WrongToken)));

    let scam = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        swap_ctx(&f, &d.router, 10, 30, &[&f.token, &scam], &f.account, NOW + 600),
        leg(&f, &f.token, &pair, 10),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::AssetNotAllowed)));
}

#[test]
fn swap_output_must_come_back_to_the_account() {
    let f = setup();
    let d = setup_dex(&f);
    let thief = Address::generate(&f.env);
    let pair = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        swap_ctx(&f, &d.router, 10, 30, &[&f.token, &d.xlm], &thief, NOW + 600),
        leg(&f, &f.token, &pair, 10),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::BadSwap)));
}

#[test]
fn swap_needs_a_real_floor_and_a_short_deadline() {
    let f = setup();
    let d = setup_dex(&f);
    let pair = Address::generate(&f.env);
    let mk = |out_min: i128, deadline: u64| {
        vec![
            &f.env,
            swap_ctx(&f, &d.router, 10, out_min, &[&f.token, &d.xlm], &f.account, deadline),
            leg(&f, &f.token, &pair, 10),
        ]
    };
    assert_eq!(check(&f, agent_sig(&f, &f.agent), mk(0, NOW + 600)), Err(Ok(Error::BadSwap)));
    assert_eq!(check(&f, agent_sig(&f, &f.agent), mk(30, NOW)), Err(Ok(Error::BadSwap)));
    assert_eq!(check(&f, agent_sig(&f, &f.agent), mk(30, NOW + 3601)), Err(Ok(Error::BadSwap)));
    assert_eq!(check(&f, agent_sig(&f, &f.agent), mk(30, NOW + 3600)), Ok(()));
}

#[test]
fn swap_path_must_cross_between_policy_token_and_an_asset() {
    let f = setup();
    let d = setup_dex(&f);
    let pair = Address::generate(&f.env);
    // policy token -> policy token is not a trade
    let ctx = vec![
        &f.env,
        swap_ctx(&f, &d.router, 10, 30, &[&f.token, &f.token], &f.account, NOW + 600),
        leg(&f, &f.token, &pair, 10),
    ];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::BadSwap)));
}

#[test]
fn selling_back_to_the_policy_token_does_not_use_caps_but_has_a_floor() {
    let f = setup();
    let d = setup_dex(&f);
    let pair = Address::generate(&f.env);
    let sell = |amount_in: i128, out_min: i128| {
        vec![
            &f.env,
            swap_ctx(&f, &d.router, amount_in, out_min, &[&d.xlm, &f.token], &f.account, NOW + 600),
            leg(&f, &d.xlm, &pair, amount_in),
        ]
    };
    // Far above per-tx cap, but it only converts value back into the account.
    assert_eq!(check(&f, agent_sig(&f, &f.agent), sell(10_000, 3_000)), Ok(()));
    assert_eq!(OrbitAccountClient::new(&f.env, &f.account).remaining(), PERIOD);
    // Floor is 0.3 out per 1 in.
    assert_eq!(
        check(&f, agent_sig(&f, &f.agent), sell(10_000, 2_999)),
        Err(Ok(Error::BelowPriceFloor))
    );
}

#[test]
fn a_swap_leg_cannot_be_inflated_beyond_the_swap_amount() {
    let f = setup();
    let d = setup_dex(&f);
    let pair = Address::generate(&f.env);
    let ctx = vec![
        &f.env,
        swap_ctx(&f, &d.router, 10, 30, &[&f.token, &d.xlm], &f.account, NOW + 600),
        leg(&f, &f.token, &pair, 11),
    ];
    // 11 > 10 pulled: falls through to the payment rules and the pair is not a recipient.
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::RecipientNotAllowed)));
}

#[test]
fn a_bare_transfer_to_a_pair_is_still_refused() {
    let f = setup();
    let pair = Address::generate(&f.env);
    let ctx = vec![&f.env, leg(&f, &f.token, &pair, 10)];
    assert_eq!(check(&f, agent_sig(&f, &f.agent), ctx), Err(Ok(Error::RecipientNotAllowed)));
}

#[test]
fn venue_and_asset_admin_works_and_revokes() {
    let f = setup();
    let d = setup_dex(&f);
    let c = OrbitAccountClient::new(&f.env, &f.account);
    assert!(c.is_venue(&d.router));
    assert_eq!(c.asset(&d.xlm).unwrap().buy_min_out_e7, 30_000_000);
    c.revoke_venue(&d.router);
    c.revoke_asset(&d.xlm);
    assert!(!c.is_venue(&d.router));
    assert!(c.asset(&d.xlm).is_none());
    assert!(c.try_allow_asset(&d.xlm, &AssetRule { buy_min_out_e7: -1, sell_min_out_e7: 0 }).is_err());
}
