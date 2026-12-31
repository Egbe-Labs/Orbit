import test from 'node:test';
import assert from 'node:assert/strict';
import { SimAccount, PolicyError, toUnits } from '../src/sim.js';

const A = 'GFRIEND' + 'A'.repeat(49);
const B = 'GOTHER' + 'B'.repeat(50);
const mk = async (o = {}) => {
  const a = new SimAccount({ perTx: 100, period: 250, windowSecs: 3600, balance: 1000, ...o });
  await a.allow(A, 0);
  return a;
};
const code = async (p) => { try { await p; return null; } catch (e) { assert.ok(e instanceof PolicyError, e.message); return e.code; } };

test('agent pays within caps', async () => {
  const a = await mk();
  await a.pay('agent', A, 100);
  assert.equal(a.state().remaining, toUnits(150));
  assert.equal(a.state().balance, toUnits(900));
});

test('per-tx cap, unknown recipient, bad amounts', async () => {
  const a = await mk();
  assert.equal(await code(a.pay('agent', A, 101)), 'OverPerTxCap');
  assert.equal(await code(a.pay('agent', B, 1)), 'RecipientNotAllowed');
  assert.equal(await code(a.pay('agent', A, 0)), 'BadAmount');
  assert.equal(await code(a.pay('agent', A, -5)), 'BadAmount');
});

test('period cap accumulates and resets with the window', async () => {
  const a = await mk();
  for (const x of [100, 100, 50]) await a.pay('agent', A, x);
  assert.equal(await code(a.pay('agent', A, 1)), 'OverPeriodCap');
  a.advance(3601);
  await a.pay('agent', A, 100);
});

test('per-recipient cap', async () => {
  const a = await mk();
  await a.allow(A, 150);
  await a.pay('agent', A, 100);
  assert.equal(await code(a.pay('agent', A, 60)), 'OverRecipientCap');
  await a.pay('agent', A, 50);
  await a.allow(B, 0);
  await a.pay('agent', B, 100);
  a.advance(3601);
  await a.pay('agent', A, 100);
});

test('agent cannot reach admin functions', async () => {
  const a = await mk();
  assert.equal(await code(a.allow(B, 0, 'agent')), 'WrongToken');
  assert.equal(await code(a.revokeAgent('agent')), 'WrongToken');
  assert.equal(await code(a.setPolicy({ perTx: 1e6, period: 1e6, windowSecs: 1 }, 'agent')), 'WrongToken');
});

test('owner with hybrid signature can do anything', async () => {
  const a = await mk();
  const e = await a.pay('owner', B, 900); // far over caps, unknown recipient
  assert.ok(e.pqBytes === 2420 && e.edBytes === 64);
  assert.equal(a.state().balance, toUnits(100));
});

test('revoked agent is locked out, owner still works', async () => {
  const a = await mk();
  await a.revokeAgent();
  assert.equal(await code(a.pay('agent', A, 1)), 'AgentRevoked');
  await a.pay('owner', A, 1);
  assert.equal(a.state().agentActive, false);
});

test('owner needs both signatures to verify (tampering is rejected)', async () => {
  const a = await mk();
  // Replace the owner's ML-DSA key: signatures made by the real key no longer verify.
  const { ml_dsa44 } = await import('@noble/post-quantum/ml-dsa.js');
  a.pq = ml_dsa44.keygen(new Uint8Array(32).fill(1));
  const real = a.pq.secretKey;
  a.pq = { publicKey: ml_dsa44.keygen(new Uint8Array(32).fill(2)).publicKey, secretKey: real };
  assert.equal(await code(a.pay('owner', A, 10)), 'BadSignature');
});

test('setPolicy validates', async () => {
  const a = await mk();
  assert.equal(await code(a.setPolicy({ perTx: 50, period: 20, windowSecs: 60 })), 'BadPolicy');
  await a.setPolicy({ perTx: 10, period: 20, windowSecs: 60 });
  assert.equal(await code(a.pay('agent', A, 11)), 'OverPerTxCap');
});

test('failed payment does not change budgets', async () => {
  const a = await mk();
  await code(a.pay('agent', A, 101));
  assert.equal(a.state().remaining, toUnits(250));
});

// ---- trading
const trader = async (o = {}) => {
  const a = await mk({ balance: 1000, ...o });
  await a.enableTrading({ buyMin: 3, sellMin: 0.25 });
  return a;
};

test('agent buys XLM within caps and floor; counts against the period cap', async () => {
  const a = await trader();
  const r = await a.swap('agent', 'buy', 40);
  assert.ok(r.out > 0n);
  assert.equal(a.state().remaining, toUnits(250 - 40));
  assert.equal(a.state().xlm, r.out);
});

test('buying over the per-tx cap or period cap is rejected', async () => {
  const a = await trader();
  assert.equal(await code(a.swap('agent', 'buy', 101)), 'OverPerTxCap');
  await a.swap('agent', 'buy', 100); await a.swap('agent', 'buy', 100);
  assert.equal(await code(a.swap('agent', 'buy', 100)), 'OverPeriodCap');
});

test('owner price floor blocks buying when XLM is too expensive', async () => {
  const a = await trader();
  a.movePrice(-40); // price falls to 2.1 XLM per USDC, below the 3.0 floor
  assert.equal(await code(a.swap('agent', 'buy', 10, 1)), 'BelowPriceFloor');
  a.movePrice(+100); // 4.2 XLM per USDC
  await a.swap('agent', 'buy', 10, 1);
});

test('trading is off until the owner enables it; agent cannot enable it', async () => {
  const a = await mk({ balance: 1000 });
  assert.equal(await code(a.swap('agent', 'buy', 10)), 'WrongToken');
  assert.equal(await code(a.enableTrading({}, 'agent')), 'WrongToken');
});

test('selling XLM back does not use the cap but respects the sell floor', async () => {
  const a = await trader();
  await a.swap('agent', 'buy', 100);
  const rem = a.state().remaining;
  const have = Number(a.state().xlm) / 1e7;
  await a.swap('agent', 'sell', have / 2);
  assert.equal(a.state().remaining, rem);
  a.movePrice(+400); // XLM crashes in USDC terms: 1/17.5 = 0.057 USDC per XLM, below the 0.25 floor
  assert.equal(await code(a.swap('agent', 'sell', have / 4)), 'BelowPriceFloor');
});

test('a swap that reverts on slippage leaves the caps untouched', async () => {
  const a = await trader();
  const orig = a.quote.bind(a);
  let n = 0;
  a.quote = (s, x) => (++n === 1 ? orig(s, x) : orig(s, x) / 2n); // market moves between quote and fill
  await assert.rejects(a.swap('agent', 'buy', 50, 1), /Swap reverted/);
  assert.equal(a.state().remaining, toUnits(250));
  assert.equal(a.state().balance, toUnits(1000));
});
