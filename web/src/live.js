// Live testnet backend: same interface as SimAccount, backed by the shared client.
import { Keypair } from '@stellar/stellar-sdk';
import { createPublicClient, createWalletClient, custom, http } from 'viem';
import * as chains from 'viem/chains';
import { OrbitClient, TESTNET, addrVal, i128Val, loadKeys } from '@lib/client.mjs';
import { EVM_CHAINS } from '@lib/cctp.mjs';
import { bridgeUsdc } from '@lib/bridge-flow.mjs';
import { toUnits } from './sim.js';

export class LiveAccount {
  constructor({ accountId, tokenId, feePayerSecret, keysJson }) {
    this.id = accountId;
    this.token = tokenId || TESTNET.usdcSac;
    this.client = new OrbitClient({
      accountId, tokenId: this.token, feePayer: Keypair.fromSecret(feePayerSecret),
      keys: loadKeys(JSON.parse(keysJson)),
    });
    this.known = new Set(); // contract has no enumeration; track what this session knows
    this.clock = 0;
  }

  async state() {
    const [{ policy, remaining }, balance, agentActive] = await Promise.all([
      this.client.status(), this.client.balance(), this.client.agentActive(),
    ]);
    const recipients = [];
    for (const addr of this.known) {
      const r = await this.client.recipient(addr);
      if (r) recipients.push({ addr, cap: r.period_cap, spent: r.spent });
    }
    return {
      policy: { perTx: policy.per_tx_cap, period: policy.period_cap, windowSecs: Number(policy.period_secs), token: policy.token },
      remaining, balance, agentActive, recipients, windowEnds: 0,
    };
  }

  async #r(p) { const r = await p; return { mode: 'live', hash: r.hash, ms: 0, edBytes: 64, pqBytes: 0 }; }
  pay(mode, to, amount) { return this.#r(this.client.pay(to, toUnits(amount), mode)); }
  async allow(to, cap = 0) { this.known.add(to); return this.#r(this.client.allow(to, toUnits(cap))); }
  revoke(to) { this.known.delete(to); return this.#r(this.client.revoke(to)); }
  revokeAgent() { return this.#r(this.client.revokeAgent()); }
  setPolicy({ perTx, period, windowSecs }) {
    return this.#r(this.client.setPolicy({ perTxCap: toUnits(perTx), periodCap: toUnits(period), periodSecs: windowSecs }));
  }
  /** Agent attempts an admin call: signed as agent, so the contract must reject it. */
  adminAsAgent(to) {
    return this.#r(this.client.sendAs('agent', this.id, 'allow_recipient', [addrVal(to), i128Val(0)]));
  }

  /** Owner: approve a router and an asset. Ids come from the connect form. */
  async enableTrading({ buyMin = 0, sellMin = 0 } = {}) {
    const { router, asset } = this.trade ?? {};
    if (!router || !asset) throw new Error('Enter the router and asset contract IDs first');
    await this.client.allowVenue(router);
    return this.#r(this.client.allowAsset(asset, toUnits(buyMin), toUnits(sellMin)));
  }
  async swap(mode, side, amount, _slippage, minOut) {
    const { router, asset } = this.trade ?? {};
    if (!router || !asset) throw new Error('Enter the router and asset contract IDs first');
    const path = side === 'buy' ? [this.token, asset] : [asset, this.token];
    if (!minOut) throw new Error('Enter the minimum amount you will accept');
    const r = await this.client.swap(router, { amountIn: toUnits(amount), outMin: toUnits(minOut), path }, mode);
    return { mode: 'live', hash: r.hash, ms: 0, edBytes: 64, pqBytes: 0 };
  }
  async #xlm() { return this.trade?.asset ? this.client.read(this.trade.asset, 'balance', [addrVal(this.id)]) : 0n; }

  async fund(chainName, amount, onStep) {
    if (!window.ethereum) throw new Error('No EVM wallet found (install MetaMask) to burn USDC on the source chain');
    const cfg = EVM_CHAINS[chainName];
    const chain = chains[cfg.viem];
    const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + chain.id.toString(16) }] });
    const transport = custom(window.ethereum);
    await bridgeUsdc({
      chainName, amount, stellar: this.client, log: onStep,
      pub: createPublicClient({ chain, transport: http() }),
      wallet: createWalletClient({ account: address, chain, transport }),
    });
  }
}
