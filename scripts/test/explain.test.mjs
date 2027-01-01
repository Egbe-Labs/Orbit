import test from 'node:test';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';
import { contractCodeFromEvents, explain } from '../lib/client.mjs';

const errVal = (code) => xdr.ScVal.scvError(xdr.ScError.sceContract(code));
const event = (topics, data) => ({
  event: () => ({ body: () => ({ v0: () => ({ topics: () => topics, data: () => data }) }) }),
});

test('finds a contract error code nested in diagnostic event data', () => {
  const ev = event([xdr.ScVal.scvSymbol('error')], xdr.ScVal.scvVec([xdr.ScVal.scvString('check_auth failed'), errVal(9)]));
  assert.equal(contractCodeFromEvents([ev]), 9);
});
test('explain uses events when the message is only Auth/InvalidAction', () => {
  const ev = event([errVal(10)], xdr.ScVal.scvVoid());
  assert.match(explain('HostError: Error(Auth, InvalidAction)', [ev]), /period cap/);
});
test('explain still reads Error(Contract, #n) from the message', () => {
  assert.match(explain('Error(Contract, #8)'), /allow-list/);
});
test('no code found leaves the message alone', () => {
  assert.equal(explain('boom', []), 'boom');
});
