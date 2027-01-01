// OrbitAccount client. Runs in Node and in the browser: no fs, no process.env.
import {
  Address, Contract, Keypair, TransactionBuilder, hash, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';

export const TESTNET = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  passphrase: 'Test SDF Network ; September 2015',
  usdcSac: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
};

export const hex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => Uint8Array.from(s.replace(/^0x/, '').match(/../g) ?? [], (h) => parseInt(h, 16));
const sym = (s) => xdr.ScVal.scvSymbol(s);
const bytes = (u) => xdr.ScVal.scvBytes(Buffer.from(u));
export const addrVal = (a) => new Address(a).toScVal();
export const i128Val = (n) => nativeToScVal(BigInt(n), { type: 'i128' });

// ---------- keys ----------

export function generateKeys() {
  return {
    ownerSecret: Keypair.random().secret(),
    agentSecret: Keypair.random().secret(),
    ownerPqSeed: hex(crypto.getRandomValues(new Uint8Array(32))),
  };
}

/** Expand stored secrets into usable signing keys. */
export function loadKeys(k) {
  return {
    owner: Keypair.fromSecret(k.ownerSecret),
    agent: Keypair.fromSecret(k.agentSecret),
    pq: ml_dsa44.keygen(unhex(k.ownerPqSeed)),
  };
}

/** Hex constructor arguments for deploying the account with these keys. */
export function constructorArgs(keys) {
  return {
    owner_ed25519: hex(keys.owner.rawPublicKey()),
    owner_ml_dsa_44: hex(keys.pq.publicKey),
    agent_ed25519: hex(keys.agent.rawPublicKey()),
  };
}

// ---------- auth entry signing ----------

/** The 32-byte payload the account's __check_auth receives as `signature_payload`. */
export function authPayload(entry, validUntil, passphrase = TESTNET.passphrase) {
  const creds = entry.credentials().address();
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(passphrase)),
      nonce: creds.nonce(),
      signatureExpirationLedger: validUntil,
      invocation: entry.rootInvocation(),
    }),
  );
  return hash(preimage.toXDR());
}

/** ScVal for `Sig::Agent(BytesN<64>)`. */
export const agentSigScVal = (sig) => xdr.ScVal.scvVec([sym('Agent'), bytes(sig)]);

/** ScVal for `Sig::Owner(OwnerSig { ed25519, ml_dsa_44 })`. Map keys must be sorted. */
export const ownerSigScVal = (ed, pq) =>
  xdr.ScVal.scvVec([
    sym('Owner'),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym('ed25519'), val: bytes(ed) }),
      new xdr.ScMapEntry({ key: sym('ml_dsa_44'), val: bytes(pq) }),
    ]),
  ]);

export function signEntry(entry, accountId, mode, keys, validUntil, passphrase = TESTNET.passphrase) {
  if (entry.credentials().switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
    return entry;
  }
  const creds = entry.credentials().address();
  if (Address.fromScAddress(creds.address()).toString() !== accountId) return entry;

  creds.signatureExpirationLedger(validUntil);
  const payload = authPayload(entry, validUntil, passphrase);
  creds.signature(
    mode === 'owner'
      ? ownerSigScVal(keys.owner.sign(payload), ml_dsa44.sign(payload, keys.pq.secretKey))
      : agentSigScVal(keys.agent.sign(payload)),
  );
  return entry;
}

// ---------- chain access ----------

/** Turn a Soroban error into something a person can read. */
const CONTRACT_ERRORS = {
  1: 'account not initialized', 2: 'agent has been revoked', 3: 'unsupported call type',
  4: 'agent may only call transfer', 5: 'agent may only move the policy token',
  6: 'agent may only spend from this account', 7: 'invalid amount',
  8: 'recipient is not on the allow-list', 9: 'over the per-transaction cap',
  10: 'over the account period cap', 11: 'invalid policy', 12: 'over this recipient\'s cap',
  13: 'asset is not approved for trading', 14: 'invalid swap (output must return to the account, deadline within 1 h)',
  15: 'price is below the owner\'s floor',
};

/** Find a contract error code (Error(Contract, #n)) anywhere inside an ScVal. */
function codeInScVal(v) {
  const kind = v.switch().name;
  if (kind === 'scvError') {
    const e = v.error();
    return e.switch().name === 'sceContract' ? e.contractCode() : undefined;
  }
  if (kind === 'scvVec') for (const x of v.vec() ?? []) { const c = codeInScVal(x); if (c !== undefined) return c; }
  if (kind === 'scvMap') for (const x of v.map() ?? []) { const c = codeInScVal(x.val()); if (c !== undefined) return c; }
  return undefined;
}

/** Contract error code from a simulation's diagnostic events, if any. */
export function contractCodeFromEvents(events = []) {
  for (const ev of events) {
    try {
      const body = ev.event().body().v0();
      for (const v of [...body.topics(), body.data()]) {
        const c = codeInScVal(v);
        if (c !== undefined) return c;
      }
    } catch { /* not a contract event */ }
  }
  return undefined;
}

export function explain(message, events) {
  const m = /Error\(Contract, #(\d+)\)/.exec(message);
  const code = m ? Number(m[1]) : contractCodeFromEvents(events);
  return code !== undefined && CONTRACT_ERRORS[code] ? `Rejected by policy: ${CONTRACT_ERRORS[code]}` : message;
}

export class OrbitClient {
  /**
   * @param {object} c
   * @param {string} c.accountId  deployed OrbitAccount (C...)
   * @param {string} c.tokenId    policy token SAC (C...)
   * @param {Keypair} c.feePayer  classic account that pays fees and sources the tx
   * @param {object} [c.keys]     from loadKeys(); needed for signed calls
   */
  constructor({ accountId, tokenId, feePayer, keys, rpcUrl = TESTNET.rpcUrl, passphrase = TESTNET.passphrase }) {
    Object.assign(this, { accountId, tokenId, feePayer, keys, rpcUrl, passphrase });
    this.server = new rpc.Server(rpcUrl);
  }

  async #tx(contractId, fn, args, auth) {
    const acct = await this.server.getAccount(this.feePayer.publicKey());
    const op = new Contract(contractId).call(fn, ...args);
    if (auth) op.body().invokeHostFunctionOp().auth(auth);
    return new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: this.passphrase })
      .addOperation(op).setTimeout(120).build();
  }

  async read(contractId, fn, args = []) {
    const sim = await this.server.simulateTransaction(await this.#tx(contractId, fn, args));
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error, sim.events));
    return sim.result?.retval ? scValToNative(sim.result.retval) : undefined;
  }

  async #send(tx, sim) {
    const final = rpc.assembleTransaction(tx, sim).build();
    final.sign(this.feePayer);
    const sent = await this.server.sendTransaction(final);
    if (sent.status === 'ERROR') throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
    let res = await this.server.getTransaction(sent.hash);
    while (res.status === 'NOT_FOUND') {
      await new Promise((r) => setTimeout(r, 1500));
      res = await this.server.getTransaction(sent.hash);
    }
    if (res.status !== 'SUCCESS') throw new Error(`transaction ${sent.hash} failed`);
    return { hash: sent.hash };
  }

  /** Call a contract fn whose auth does not involve the OrbitAccount (e.g. CCTP forwarder). */
  async sendPlain(contractId, fn, args) {
    const tx = await this.#tx(contractId, fn, args);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error, sim.events));
    return this.#send(tx, sim);
  }

  /** Call a contract fn that needs the OrbitAccount's authorization, signed as `mode`. */
  async sendAs(mode, contractId, fn, args) {
    if (!this.keys) throw new Error('keys not loaded');
    // 1. Simulate to record the auth entries needed.
    let sim = await this.server.simulateTransaction(await this.#tx(contractId, fn, args));
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error, sim.events));
    // 2. Sign the account's entries, then re-simulate so the footprint covers the
    //    account storage that __check_auth reads and writes.
    const validUntil = (await this.server.getLatestLedger()).sequence + 100;
    const signed = (sim.result?.auth ?? []).map((e) =>
      signEntry(xdr.SorobanAuthorizationEntry.fromXDR(e.toXDR()), this.accountId, mode, this.keys, validUntil, this.passphrase));
    const tx = await this.#tx(contractId, fn, args, signed);
    sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error, sim.events));
    // 3. Assemble, sign as fee payer, submit.
    return this.#send(tx, sim);
  }

  // ---- account operations
  status() {
    return Promise.all([
      this.read(this.accountId, 'policy'),
      this.read(this.accountId, 'remaining'),
    ]).then(([policy, remaining]) => ({ policy, remaining }));
  }
  recipient(to) { return this.read(this.accountId, 'recipient', [addrVal(to)]); }
  allow(to, periodCap = 0) {
    return this.sendAs('owner', this.accountId, 'allow_recipient', [addrVal(to), i128Val(periodCap)]);
  }
  revoke(to) { return this.sendAs('owner', this.accountId, 'revoke_recipient', [addrVal(to)]); }
  revokeAgent() { return this.sendAs('owner', this.accountId, 'revoke_agent', []); }
  /** Owner: approve a DEX router and an asset with price floors (min out per 1e7 in, raw units). */
  allowVenue(router) { return this.sendAs('owner', this.accountId, 'allow_venue', [addrVal(router)]); }
  revokeVenue(router) { return this.sendAs('owner', this.accountId, 'revoke_venue', [addrVal(router)]); }
  allowAsset(token, buyMinOutE7 = 0, sellMinOutE7 = 0) {
    const f = (k, v) => new xdr.ScMapEntry({ key: sym(k), val: i128Val(v) });
    const rule = xdr.ScVal.scvMap([f('buy_min_out_e7', buyMinOutE7), f('sell_min_out_e7', sellMinOutE7)]);
    return this.sendAs('owner', this.accountId, 'allow_asset', [addrVal(token), rule]);
  }
  /**
   * Trade through an approved router (Soroswap interface). `path` is token addresses,
   * policy token first when buying, last when selling. Output always returns to the account.
   */
  swap(router, { amountIn, outMin, path, deadlineSecs = 600 }, mode = 'agent') {
    const pathVal = xdr.ScVal.scvVec(path.map((a) => addrVal(a)));
    const deadline = nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + deadlineSecs), { type: 'u64' });
    return this.sendAs(mode, router, 'swap_exact_tokens_for_tokens',
      [i128Val(amountIn), i128Val(outMin), pathVal, addrVal(this.accountId), deadline]);
  }
  agentActive() { return this.read(this.accountId, 'agent_active'); }
  /** Policy struct map keys must be sorted: per_tx_cap, period_cap, period_secs, token. */
  setPolicy({ perTxCap, periodCap, periodSecs, token = this.tokenId }) {
    const f = (k, v) => new xdr.ScMapEntry({ key: sym(k), val: v });
    const policy = xdr.ScVal.scvMap([
      f('per_tx_cap', i128Val(perTxCap)), f('period_cap', i128Val(periodCap)),
      f('period_secs', nativeToScVal(BigInt(periodSecs), { type: 'u64' })), f('token', addrVal(token)),
    ]);
    return this.sendAs('owner', this.accountId, 'set_policy', [policy]);
  }
  pay(to, amount, mode = 'agent') {
    return this.sendAs(mode, this.tokenId, 'transfer', [addrVal(this.accountId), addrVal(to), i128Val(amount)]);
  }
  balance() { return this.read(this.tokenId, 'balance', [addrVal(this.accountId)]); }
}
