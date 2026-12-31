// Circle CCTP V2: EVM -> Stellar. Pure helpers plus the testnet constants.
// Sources: Circle docs "Transfer USDC between Stellar and Arc" (Arc -> Stellar tab)
// and "CCTP Stellar contracts and interfaces". Re-check addresses against those
// pages before using mainnet.
import { StrKey } from '@stellar/stellar-sdk';
import { hex, unhex } from './client.mjs';

export const STELLAR_DOMAIN = 27;
export const FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
export const IRIS_SANDBOX = 'https://iris-api-sandbox.circle.com';

/** Same address on every EVM chain in the CCTP V2 testnet fleet. */
export const EVM_TOKEN_MESSENGER_V2 = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';

/** Source chains. `domain` is the CCTP domain id; `usdc` is that chain's testnet USDC. */
export const EVM_CHAINS = {
  'base-sepolia': { domain: 6, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', viem: 'baseSepolia' },
  'ethereum-sepolia': { domain: 0, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', viem: 'sepolia' },
  'arbitrum-sepolia': { domain: 3, usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', viem: 'arbitrumSepolia' },
};

/** The forwarder's 32-byte raw id, as 0x-hex (used for mintRecipient and destinationCaller). */
export const forwarderBytes32 = () => '0x' + hex(StrKey.decodeContract(FORWARDER));

/**
 * hookData telling the forwarder where to send the minted USDC on Stellar:
 * 24 zero bytes, u32 BE version (0), u32 BE strkey length, then the strkey (G..., C... or M...).
 */
export function hookData(recipient) {
  if (!/^[GCM][A-Z2-7]{55,}$/.test(recipient)) throw new Error('recipient must be a G, C or M strkey');
  const s = new TextEncoder().encode(recipient);
  const out = new Uint8Array(32 + s.length);
  new DataView(out.buffer).setUint32(28, s.length, false); // version (bytes 24-27) stays 0
  out.set(s, 32);
  return '0x' + hex(out);
}

/** USDC has 6 decimals in CCTP messages; this converts "12.5" to 12500000n. */
export function usdcUnits(amount) {
  const [w, f = ''] = String(amount).split('.');
  if (f.length > 6 || !/^\d+$/.test(w) || !/^\d*$/.test(f)) throw new Error('amount must have at most 6 decimals');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0') || '0');
}

/** Poll Circle's Iris API until the burn is attested. Returns { message, attestation } as bytes. */
export async function waitForAttestation(srcDomain, burnTxHash, { iris = IRIS_SANDBOX, onTick, fetchImpl = fetch } = {}) {
  for (;;) {
    const r = await fetchImpl(`${iris}/v2/messages/${srcDomain}?transactionHash=${burnTxHash}`);
    if (r.ok) {
      const m = (await r.json()).messages?.[0];
      if (m?.status === 'complete') return { message: unhex(m.message), attestation: unhex(m.attestation) };
      onTick?.(m?.status ?? 'pending');
    } else if (r.status !== 404) {
      throw new Error(`Iris returned HTTP ${r.status}`);
    }
    await new Promise((res) => setTimeout(res, 5000));
  }
}
