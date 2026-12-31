import test from 'node:test';
import assert from 'node:assert/strict';
import { StrKey } from '@stellar/stellar-sdk';
import { bridgeUsdc } from '../lib/bridge-flow.mjs';
import { EVM_CHAINS, EVM_TOKEN_MESSENGER_V2, FORWARDER, forwarderBytes32 } from '../lib/cctp.mjs';

test('bridgeUsdc burns to the forwarder with hookData, then mints on Stellar', async () => {
  const account = StrKey.encodeContract(Buffer.alloc(32, 3));
  const writes = [];
  const pub = {
    readContract: async () => 10_000_000n,
    waitForTransactionReceipt: async () => ({}),
  };
  const wallet = {
    account: { address: '0x0000000000000000000000000000000000000001' },
    writeContract: async (c) => { writes.push(c); return '0xabc'; },
  };
  const plain = [];
  const stellar = { accountId: account, sendPlain: async (id, fn, args) => { plain.push({ id, fn, args }); return { hash: 'H' }; } };

  const realFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(url, /iris-api-sandbox\.circle\.com\/v2\/messages\/6\?transactionHash=0xabc/);
    return { ok: true, json: async () => ({ messages: [{ status: 'complete', message: '0x0a0b', attestation: '0x0c' }] }) };
  };
  try {
    const out = await bridgeUsdc({ chainName: 'base-sepolia', amount: '2.5', pub, wallet, stellar });
    assert.equal(out.stellarHash, 'H');
  } finally { global.fetch = realFetch; }

  const [approve, burn] = writes;
  assert.equal(approve.functionName, 'approve');
  assert.deepEqual(approve.args, [EVM_TOKEN_MESSENGER_V2, 2_500_000n]);
  assert.equal(burn.functionName, 'depositForBurnWithHook');
  const [amount, domain, mintRecipient, token, caller, maxFee, finality, hook] = burn.args;
  assert.equal(amount, 2_500_000n);
  assert.equal(domain, 27);
  assert.equal(mintRecipient, forwarderBytes32());
  assert.equal(caller, forwarderBytes32());
  assert.equal(token, EVM_CHAINS['base-sepolia'].usdc);
  assert.equal(maxFee, 500n);
  assert.equal(finality, 2000);
  assert.ok(Buffer.from(hook.slice(2), 'hex').subarray(32).toString().startsWith('C'));

  assert.equal(plain[0].id, FORWARDER);
  assert.equal(plain[0].fn, 'mint_and_forward');
  assert.deepEqual([...plain[0].args[0].bytes()], [0x0a, 0x0b]);
  assert.deepEqual([...plain[0].args[1].bytes()], [0x0c]);
});

test('bridgeUsdc refuses when the EVM balance is too low', async () => {
  const pub = { readContract: async () => 1n };
  await assert.rejects(
    bridgeUsdc({ chainName: 'base-sepolia', amount: '1', pub, wallet: { account: { address: '0x1' } }, stellar: {} }),
    /below/,
  );
});
