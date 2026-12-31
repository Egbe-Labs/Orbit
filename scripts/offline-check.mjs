// Offline sanity check of signing + ScVal shapes (no network).
import assert from 'node:assert';
import { Address, Keypair, xdr } from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { authPayload, signEntry, generateKeys } from './lib/client.mjs';

const account = Keypair.random().publicKey(); // stand-in address
const token = Keypair.random().publicKey();
const mk = () => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: new Address(account).toScAddress(),
      nonce: new xdr.Int64(7), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
  rootInvocation: new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(token).toScAddress(),
        functionName: 'transfer', args: [],
      })),
    subInvocations: [],
  }),
});

const k = generateKeys();
const keys = {
  owner: Keypair.fromSecret(k.ownerSecret), agent: Keypair.fromSecret(k.agentSecret),
  pq: ml_dsa44.keygen(Buffer.from(k.ownerPqSeed, 'hex')),
};
const a = signEntry(mk(), account, 'agent', keys, 123).credentials().address();
assert.equal(a.signature().vec()[0].sym().toString(), 'Agent');
assert.equal(a.signature().vec()[1].bytes().length, 64);

const e = mk();
const o = signEntry(e, account, 'owner', keys, 123).credentials().address().signature().vec();
assert.equal(o[0].sym().toString(), 'Owner');
const m = o[1].map();
assert.deepEqual(m.map((x) => x.key().sym().toString()), ['ed25519', 'ml_dsa_44']);
assert.equal(m[0].val().bytes().length, 64);
assert.equal(m[1].val().bytes().length, 2420);

// Both signatures cover the same 32-byte payload and verify.
const payload = authPayload(e, 123);
assert.equal(payload.length, 32);
assert.ok(keys.owner.verify(payload, m[0].val().bytes()));
assert.ok(ml_dsa44.verify(m[1].val().bytes(), payload, keys.pq.publicKey));

// Entries for other addresses are left alone.
const other = mk();
signEntry(other, Keypair.random().publicKey(), 'agent', keys, 123);
assert.equal(other.credentials().address().signature().switch().name, 'scvVoid');
console.log('offline checks passed');

// Swap and asset-rule encodings
import { OrbitClient, i128Val } from './lib/client.mjs';
const c = new OrbitClient({ accountId: account, tokenId: token, feePayer: Keypair.random(), keys });
let captured;
c.sendAs = async (mode, id, fn, args) => { captured = { mode, id, fn, args }; return { hash: 'x' }; };
await c.allowAsset(token, 30_000_000, 3_000_000);
assert.equal(captured.fn, 'allow_asset');
assert.deepEqual(captured.args[1].map().map((e) => e.key().sym().toString()), ['buy_min_out_e7', 'sell_min_out_e7']);
await c.swap(token, { amountIn: 100, outMin: 300, path: [token, account] });
assert.equal(captured.mode, 'agent');
assert.equal(captured.fn, 'swap_exact_tokens_for_tokens');
assert.equal(captured.args.length, 5);
assert.equal(captured.args[2].vec().length, 2);
assert.equal(captured.args[4].switch().name, 'scvU64');
console.log('swap encoding checks passed');
