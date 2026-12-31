#!/usr/bin/env node
// CLI for OrbitAccount. Usage:
//   node orbit.mjs keygen
//   node orbit.mjs status
//   node orbit.mjs allow  <recipient> [period-cap]      (owner: Ed25519 + ML-DSA-44)
//   node orbit.mjs revoke <recipient>                   (owner)
//   node orbit.mjs revoke-agent                         (owner)
//   node orbit.mjs pay <recipient> <amount> [--as owner] (agent by default)
//   node orbit.mjs remit family.json                    (agent pays each family member's monthly allowance)
//   node orbit.mjs allow-venue <router> | allow-asset <token> <buy-floor-e7> <sell-floor-e7>   (owner)
//   node orbit.mjs swap <router> <amount-in> <min-out> <token-in> <token-out>                  (agent)
// Env: SOURCE_SECRET (funded classic account paying fees), ACCOUNT_ID, TOKEN_ID,
//      RPC_URL, NETWORK_PASSPHRASE (default testnet).
import { Keypair } from '@stellar/stellar-sdk';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { OrbitClient, TESTNET, constructorArgs, generateKeys, loadKeys } from './lib/client.mjs';

export const KEYS_FILE = new URL('./.keys.json', import.meta.url);
const need = (n) => process.env[n] ?? (() => { throw new Error(`Set ${n}`); })();
const show = (_, v) => (typeof v === 'bigint' ? v.toString() : v);

export function clientFromEnv() {
  if (!existsSync(KEYS_FILE)) throw new Error('Run `node orbit.mjs keygen` first.');
  return new OrbitClient({
    accountId: need('ACCOUNT_ID'),
    tokenId: process.env.TOKEN_ID ?? TESTNET.usdcSac,
    feePayer: Keypair.fromSecret(need('SOURCE_SECRET')),
    keys: loadKeys(JSON.parse(readFileSync(KEYS_FILE, 'utf8'))),
    rpcUrl: process.env.RPC_URL ?? TESTNET.rpcUrl,
    passphrase: process.env.NETWORK_PASSPHRASE ?? TESTNET.passphrase,
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const asOwner = rest[rest.indexOf('--as') + 1] === 'owner';
  switch (cmd) {
    case 'keygen': {
      if (existsSync(KEYS_FILE)) throw new Error(`${KEYS_FILE.pathname} exists; delete it to regenerate.`);
      const k = generateKeys();
      writeFileSync(KEYS_FILE, JSON.stringify(k, null, 2), { mode: 0o600 });
      const a = constructorArgs(loadKeys(k));
      console.log('Constructor args for deploy:');
      for (const [n, v] of Object.entries(a)) console.log(`  --${n} ${v}`);
      console.log('Secrets saved to scripts/.keys.json (git-ignored). Never commit it.');
      break;
    }
    case 'status': {
      const c = clientFromEnv();
      const { policy, remaining } = await c.status();
      console.log('policy   ', JSON.stringify(policy, show));
      console.log('remaining', remaining.toString());
      console.log('balance  ', (await c.balance()).toString());
      break;
    }
    case 'allow': console.log(await clientFromEnv().allow(rest[0], rest[1] ?? 0)); break;
    case 'revoke': console.log(await clientFromEnv().revoke(rest[0])); break;
    case 'revoke-agent': console.log(await clientFromEnv().revokeAgent()); break;
    case 'pay': console.log(await clientFromEnv().pay(rest[0], rest[1], asOwner ? 'owner' : 'agent')); break;
    case 'remit': {
      // family.json: [{ "name": "Mum", "address": "G...", "monthly": "250" }, ...] (USDC)
      const family = JSON.parse(readFileSync(rest[0], 'utf8'));
      const c = clientFromEnv();
      for (const m of family) {
        const units = BigInt(Math.round(Number(m.monthly) * 1e7));
        try {
          const r = await c.pay(m.address, units);
          console.log(`sent ${m.monthly} to ${m.name}: ${r.hash}`);
        } catch (e) { console.error(`${m.name}: ${e.message}`); process.exitCode = 1; }
      }
      break;
    }
    case 'allow-venue': console.log(await clientFromEnv().allowVenue(rest[0])); break;
    case 'allow-asset': console.log(await clientFromEnv().allowAsset(rest[0], rest[1] ?? 0, rest[2] ?? 0)); break;
    case 'swap': {
      const [router, amountIn, outMin, tokenIn, tokenOut] = rest;
      console.log(await clientFromEnv().swap(router, { amountIn, outMin, path: [tokenIn, tokenOut] }));
      break;
    }
    default:
      console.log('commands: keygen | status | allow <to> [cap] | revoke <to> | revoke-agent | pay <to> <amount> [--as owner] | remit <family.json> | allow-venue | allow-asset | swap');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
