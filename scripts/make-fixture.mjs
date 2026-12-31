// Regenerates the ML-DSA interop fixture used by the Rust test
// `js_client_ml_dsa_signature_verifies_on_host`.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { writeFileSync } from 'fs';
const hex = (u) => Buffer.from(u).toString('hex');
const { publicKey, secretKey } = ml_dsa44.keygen(new Uint8Array(32).fill(5));
const msg = new Uint8Array(32).fill(9);
const sig = ml_dsa44.sign(msg, secretKey);
writeFileSync(
  new URL('../contracts/orbit-account/src/noble_fixture.json', import.meta.url),
  JSON.stringify({ pk: hex(publicKey), msg: hex(msg), sig: hex(sig) }),
);
