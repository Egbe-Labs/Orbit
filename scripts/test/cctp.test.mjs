import test from 'node:test';
import assert from 'node:assert/strict';
import { StrKey, Keypair } from '@stellar/stellar-sdk';
import { FORWARDER, forwarderBytes32, hookData, usdcUnits, waitForAttestation } from '../lib/cctp.mjs';

test('forwarder strkey decodes to 32 bytes and round-trips', () => {
  const b = forwarderBytes32();
  assert.equal(b.length, 2 + 64);
  assert.equal(StrKey.encodeContract(Buffer.from(b.slice(2), 'hex')), FORWARDER);
});

test('hookData layout: 24 zero bytes, version 0, length, strkey', () => {
  const recipient = StrKey.encodeContract(Buffer.alloc(32, 7));
  const h = Buffer.from(hookData(recipient).slice(2), 'hex');
  assert.deepEqual([...h.subarray(0, 24)], new Array(24).fill(0));
  assert.equal(h.readUInt32BE(24), 0);
  assert.equal(h.readUInt32BE(28), recipient.length);
  assert.equal(h.subarray(32).toString('utf8'), recipient);
  const g = Keypair.random().publicKey();
  assert.equal(Buffer.from(hookData(g).slice(2), 'hex').readUInt32BE(28), 56);
});

test('hookData rejects non-strkeys', () => {
  assert.throws(() => hookData('0xabc'));
});

test('usdcUnits', () => {
  assert.equal(usdcUnits('1'), 1_000_000n);
  assert.equal(usdcUnits('12.5'), 12_500_000n);
  assert.equal(usdcUnits('0.000001'), 1n);
  assert.throws(() => usdcUnits('0.0000001'));
  assert.throws(() => usdcUnits('abc'));
});

test('waitForAttestation polls until complete', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    assert.match(url, /\/v2\/messages\/6\?transactionHash=0xabc$/);
    if (calls === 1) return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ messages: [{ status: 'complete', message: '0x0102', attestation: '0xaabb' }] }) };
  };
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (f) => realSetTimeout(f, 0);
  try {
    const r = await waitForAttestation(6, '0xabc', { fetchImpl });
    assert.deepEqual([...r.message], [1, 2]);
    assert.deepEqual([...r.attestation], [0xaa, 0xbb]);
  } finally { global.setTimeout = realSetTimeout; }
});
