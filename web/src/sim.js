// In-browser simulator of OrbitAccount. It mirrors the Rust contract's rules and
// error codes (contracts/orbit-account/src/lib.rs) and uses REAL signatures:
// Ed25519 for the agent, Ed25519 + ML-DSA-44 for the owner, verified before any
// policy check runs. The Rust contract is the source of truth; this is for demos.
import { Keypair } from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';

export const UNIT = 10_000_000n; // 7-decimal token units per 1.0
export const toUnits = (x) => BigInt(Math.round(Number(x) * 1e7));
export const fromUnits = (u) => Number(u) / 1e7;

export const ERRORS = {
  AgentRevoked: [2, 'agent has been revoked'],
  UnsupportedContext: [3, 'unsupported call type'],
  NotATransfer: [4, 'agent may only call transfer'],
  WrongToken: [5, 'agent may only move the policy token'],
  WrongSource: [6, 'agent may only spend from this account'],
  BadAmount: [7, 'invalid amount'],
  RecipientNotAllowed: [8, 'recipient is not on the allow-list'],
  OverPerTxCap: [9, 'over the per-transaction cap'],
  OverPeriodCap: [10, 'over the account period cap'],
  BadPolicy: [11, 'invalid policy'],
  OverRecipientCap: [12, "over this recipient's cap"],
  AssetNotAllowed: [13, 'asset is not approved for trading'],
  BadSwap: [14, 'invalid swap'],
  BelowPriceFloor: [15, "price is below the owner's floor"],
  BadSignature: [0, 'signature did not verify'],
};

export class PolicyError extends Error {
  constructor(name) {
    super(`Rejected by policy: ${ERRORS[name][1]}`);
    this.code = name;
  }
}

const enc = new TextEncoder();
const sha256 = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
let counter = 0;

export class SimAccount {
  constructor({ perTx = 50, period = 120, windowSecs = 86400, balance = 0, now = 1_700_000_000 } = {}) {
    this.id = 'CSIM' + 'A'.repeat(52);
    this.token = 'CUSDC' + 'S'.repeat(51);
    this.clock = now;
    this.policy = { perTx: toUnits(perTx), period: toUnits(period), windowSecs };
    this.balanceU = toUnits(balance);
    this.window = { start: 0, spent: 0n };
    this.recipients = new Map(); // addr -> {cap, spent, start}
    this.agentActive = true;
    // Trading: one approved router and one approved asset (XLM), with owner price floors.
    this.venueOn = false;
    this.asset = null; // { buyMin, sellMin } in out-per-in, as 7-decimal units
    this.xlmU = 0n;
    this.pool = { usdc: 2_000_000, xlm: 7_000_000, fee: 0.003 }; // price: 3.5 XLM per USDC
    this.owner = Keypair.random();
    this.agent = Keypair.random();
    this.pq = ml_dsa44.keygen(crypto.getRandomValues(new Uint8Array(32)));
    this.history = [];
  }

  // ---- time
  advance(secs) { this.clock += secs; }

  // ---- views
  #window() {
    const w = this.window;
    return w.start === 0 || this.clock >= w.start + this.policy.windowSecs ? { start: this.clock, spent: 0n } : w;
  }
  #rolled(r) {
    return r.start === 0 || this.clock >= r.start + this.policy.windowSecs ? { ...r, start: this.clock, spent: 0n } : { ...r };
  }
  state() {
    return {
      policy: { ...this.policy, token: this.token },
      remaining: this.policy.period - this.#window().spent,
      windowEnds: this.window.start ? this.window.start + this.policy.windowSecs : 0,
      balance: this.balanceU,
      xlm: this.xlmU,
      price: this.pool.xlm / this.pool.usdc,
      trading: { enabled: this.venueOn && !!this.asset, buyMin: this.asset?.buyMin ?? 0n, sellMin: this.asset?.sellMin ?? 0n },
      agentActive: this.agentActive,
      recipients: [...this.recipients].map(([addr, r]) => ({ addr, cap: r.cap, spent: this.#rolled(r).spent })),
    };
  }

  // ---- signing (client side)
  async #sign(mode, action) {
    const payload = await sha256(`${this.id}|${++counter}|${JSON.stringify(action, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    if (mode === 'owner') {
      const t0 = performance.now();
      const ed = this.owner.sign(payload);
      const pq = ml_dsa44.sign(payload, this.pq.secretKey);
      return { mode, payload, ed, pq, ms: performance.now() - t0 };
    }
    return { mode, payload, ed: this.agent.sign(payload), ms: 0 };
  }

  // ---- __check_auth
  #checkAuth(sig, action) {
    if (sig.mode === 'owner') {
      if (!this.owner.verify(sig.payload, sig.ed)) throw new PolicyError('BadSignature');
      if (!ml_dsa44.verify(sig.pq, sig.payload, this.pq.publicKey)) throw new PolicyError('BadSignature');
      return; // owner may do anything
    }
    if (!this.agentActive) throw new PolicyError('AgentRevoked');
    if (!this.agent.verify(sig.payload, sig.ed)) throw new PolicyError('BadSignature');
    const a = action;
    if (a.contract === 'router') return this.#checkSwap(a);
    if (a.contract !== 'token') throw new PolicyError('WrongToken'); // includes admin calls on the account
    if (a.fn !== 'transfer') throw new PolicyError('NotATransfer');
    if (a.from !== this.id) throw new PolicyError('WrongSource');
    if (a.amount <= 0n) throw new PolicyError('BadAmount');
    const stored = this.recipients.get(a.to);
    if (!stored) throw new PolicyError('RecipientNotAllowed');
    if (a.amount > this.policy.perTx) throw new PolicyError('OverPerTxCap');
    const w = this.#window();
    if (w.spent + a.amount > this.policy.period) throw new PolicyError('OverPeriodCap');
    const r = this.#rolled(stored);
    if (r.cap > 0n && r.spent + a.amount > r.cap) throw new PolicyError('OverRecipientCap');
    // all checks passed: commit
    this.window = { start: w.start, spent: w.spent + a.amount };
    this.recipients.set(a.to, { ...r, spent: r.spent + a.amount });
  }

  #checkSwap(a) {
    if (!this.venueOn) throw new PolicyError('WrongToken'); // unapproved router
    if (a.amountIn <= 0n || a.outMin <= 0n) throw new PolicyError('BadSwap');
    if (!this.asset) throw new PolicyError('AssetNotAllowed');
    const floor = a.side === 'buy' ? this.asset.buyMin : this.asset.sellMin;
    // out_min / amount_in >= floor / 1e7
    if (floor > 0n && a.outMin * UNIT < a.amountIn * floor) throw new PolicyError('BelowPriceFloor');
    if (a.side === 'buy') {
      if (a.amountIn > this.policy.perTx) throw new PolicyError('OverPerTxCap');
      const w = this.#window();
      if (w.spent + a.amountIn > this.policy.period) throw new PolicyError('OverPeriodCap');
      this.window = { start: w.start, spent: w.spent + a.amountIn };
    }
  }

  /** Constant-product quote with fee. Returns output in 7-decimal units. */
  quote(side, amountInUnits) {
    const inp = fromUnits(amountInUnits) * (1 - this.pool.fee);
    const [rin, rout] = side === 'buy' ? [this.pool.usdc, this.pool.xlm] : [this.pool.xlm, this.pool.usdc];
    return toUnits((rout * inp) / (rin + inp));
  }

  #snap() {
    return {
      window: { ...this.window }, recipients: new Map([...this.recipients].map(([k, v]) => [k, { ...v }])),
      balanceU: this.balanceU, xlmU: this.xlmU, pool: { ...this.pool },
    };
  }
  #restore(s) { Object.assign(this, { window: s.window, recipients: s.recipients, balanceU: s.balanceU, xlmU: s.xlmU, pool: s.pool }); }

  async #run(mode, action, effect) {
    const sig = await this.#sign(mode, action);
    const snap = this.#snap();
    try {
      this.#checkAuth(sig, action);
      effect();
    } catch (e) {
      this.#restore(snap); // a failed transaction changes nothing on chain
      throw e;
    }
    const entry = { mode, ms: sig.ms, edBytes: sig.ed.length, pqBytes: sig.pq?.length ?? 0 };
    this.history.push(entry);
    return entry;
  }

  // ---- operations (same names as the live backend)
  async pay(mode, to, amount) {
    const amt = toUnits(amount);
    const action = { contract: 'token', fn: 'transfer', from: this.id, to, amount: amt };
    // On chain a short balance reverts the whole transaction, budgets included.
    if (mode === 'owner' && this.balanceU < amt) throw new Error('insufficient balance in account');
    if (mode === 'agent' && this.balanceU < amt && amt <= this.policy.perTx) throw new Error('insufficient balance in account');
    return this.#run(mode, action, () => { this.balanceU -= amt; });
  }
  async #admin(mode, fn, effect, args = {}) {
    return this.#run(mode, { contract: 'account', fn, ...args }, effect);
  }
  allow(to, cap = 0, mode = 'owner') {
    return this.#admin(mode, 'allow_recipient', () => {
      const prev = this.recipients.get(to) ?? { cap: 0n, spent: 0n, start: 0 };
      this.recipients.set(to, { ...prev, cap: toUnits(cap) });
    }, { to });
  }
  /** Agent attempts an admin call; the policy must reject it. */
  adminAsAgent(to) { return this.allow(to, 0, 'agent'); }
  revoke(to, mode = 'owner') { return this.#admin(mode, 'revoke_recipient', () => this.recipients.delete(to), { to }); }
  revokeAgent(mode = 'owner') { return this.#admin(mode, 'revoke_agent', () => { this.agentActive = false; }); }
  setPolicy({ perTx, period, windowSecs }, mode = 'owner') {
    return this.#admin(mode, 'set_policy', () => {
      const p = { perTx: toUnits(perTx), period: toUnits(period), windowSecs };
      if (p.perTx <= 0n || p.period < p.perTx || p.windowSecs <= 0) throw new PolicyError('BadPolicy');
      this.policy = p;
    });
  }

  /** Owner: approve the router and XLM with price floors (XLM per USDC when buying, USDC per XLM when selling). */
  enableTrading({ buyMin = 0, sellMin = 0 } = {}, mode = 'owner') {
    return this.#admin(mode, 'allow_venue', () => {
      this.venueOn = true;
      this.asset = { buyMin: toUnits(buyMin), sellMin: toUnits(sellMin) };
    });
  }
  disableTrading(mode = 'owner') { return this.#admin(mode, 'revoke_venue', () => { this.venueOn = false; this.asset = null; }); }

  /**
   * Trade through the approved router. The agent sets its own minimum output from
   * the current quote and a slippage tolerance; the contract only sees that minimum.
   */
  async swap(mode, side, amount, slippagePct = 1) {
    const amountIn = toUnits(amount);
    const quoted = this.quote(side, amountIn);
    const outMin = (quoted * BigInt(Math.round((100 - slippagePct) * 100))) / 10000n;
    const action = { contract: 'router', fn: 'swap_exact_tokens_for_tokens', side, amountIn, outMin };
    let out = 0n;
    await this.#run(mode, action, () => {
      if (side === 'buy' ? this.balanceU < amountIn : this.xlmU < amountIn) throw new Error('insufficient balance in account');
      out = this.quote(side, amountIn);
      if (out < outMin) throw new Error('Swap reverted: the market moved and the output fell below your minimum');
      const inp = fromUnits(amountIn), o = fromUnits(out);
      if (side === 'buy') { this.balanceU -= amountIn; this.xlmU += out; this.pool.usdc += inp; this.pool.xlm -= o; }
      else { this.xlmU -= amountIn; this.balanceU += out; this.pool.xlm += inp; this.pool.usdc -= o; }
    });
    return { mode, ms: 0, edBytes: 64, pqBytes: 0, out, outMin };
  }
  /** Market moves: scale XLM reserves, which changes the XLM-per-USDC price. */
  movePrice(pct) { this.pool.xlm *= 1 + pct / 100; }

  /** Simulated CCTP funding. Real flow: lib/bridge-flow.mjs. */
  async fund(chain, amount, onStep, delay = 900) {
    const wait = () => new Promise((r) => setTimeout(r, delay));
    const steps = [
      `Approve ${amount} USDC on ${chain}`,
      `Burn on ${chain} (depositForBurnWithHook, domain 27)`,
      'Circle attestation complete',
      'mint_and_forward on Stellar CctpForwarder',
    ];
    for (const s of steps) { await wait(); onStep(s); }
    this.balanceU += toUnits(amount);
  }
}
