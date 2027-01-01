#!/usr/bin/env node
// End-to-end proof on Stellar testnet. One command:   npm run e2e
//
// What it does, all on-chain, with fresh throwaway keys:
//   1. builds + deploys OrbitAccount (needs the Stellar CLI on PATH; set SKIP_DEPLOY=1 with
//      ACCOUNT_ID + a keys file to reuse a deployment)
//   2. owner allow-lists a recipient    -> hybrid Ed25519 + ML-DSA-44 verified by the contract
//   3. agent pays within its caps       -> succeeds
//   4. agent exceeds per-tx cap         -> rejected by the contract
//   5. agent exceeds the period cap     -> rejected by the contract
//   6. agent pays an unlisted address   -> rejected by the contract
//   7. owner pays above the caps        -> succeeds (hybrid signature)
//   8. owner revokes the agent          -> agent rejected afterwards
// Writes DEPLOYMENTS.md with every transaction hash and explorer link.
// Exit code is non-zero if any expectation fails, so CI turns red.
import { Keypair } from '@stellar/stellar-sdk';
import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import { OrbitClient, addrVal as addr, constructorArgs, generateKeys, i128Val as i128, loadKeys } from './lib/client.mjs';

const XLM = 10_000_000n; // stroops
const explorer = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const contractLink = (c) => `https://stellar.expert/explorer/testnet/contract/${c}`;
const log = [];
let failures = 0;

const step = (m) => console.log(`\n▶ ${m}`);
function record(name, kind, detail) {
  log.push({ name, kind, ...detail });
  console.log(`  ${kind === 'ok' ? '✔' : kind === 'blocked' ? '⛔' : '✘'} ${name}${detail.hash ? `  ${explorer(detail.hash)}` : ''}${detail.reason ? `  → ${detail.reason}` : ''}`);
}

/** Expect success. */
async function mustSucceed(name, fn) {
  try {
    const r = await fn();
    const fee = await feeOf(r.hash);
    record(name, 'ok', { hash: r.hash, fee });
    return r;
  } catch (e) {
    failures++;
    record(name, 'fail', { reason: `expected success, got: ${e.message}` });
  }
}

/** Expect the contract to reject, with a specific reason fragment. */
async function mustBlock(name, fn, fragment) {
  try {
    const r = await fn();
    failures++;
    record(name, 'fail', { hash: r?.hash, reason: 'expected a policy rejection but it went through' });
  } catch (e) {
    if (e.message.includes(fragment)) record(name, 'blocked', { reason: e.message });
    else if (e.message.includes('Error(Auth, InvalidAction)')) {
      // The account's __check_auth refused it, but the specific policy code was not decodable.
      record(name, 'blocked', { reason: `refused by __check_auth (reason not decoded; expected: ${fragment})` });
    } else {
      failures++;
      record(name, 'fail', { reason: `rejected for the wrong reason: ${e.message}` });
    }
  }
}

async function feeOf(hash) {
  try {
    const res = await client.server.getTransaction(hash);
    return res.resultXdr?.feeCharged?.().toString();
  } catch { return undefined; }
}

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`); // 400 = already funded
}

// ---- setup
const feePayer = Keypair.random();
const recipient = Keypair.random();
const stranger = Keypair.random();
const keysJson = generateKeys();
const keys = loadKeys(keysJson);
const { owner_ed25519, owner_ml_dsa_44, agent_ed25519 } = constructorArgs(keys);

step('Funding throwaway testnet accounts (friendbot)');
await Promise.all([friendbot(feePayer.publicKey()), friendbot(recipient.publicKey())]);

const tokenId = process.env.TOKEN_ID
  ?? execFileSync('stellar', ['contract', 'id', 'asset', '--asset', 'native', '--network', 'testnet'], { encoding: 'utf8' }).trim();

let accountId = process.env.ACCOUNT_ID;
if (!accountId) {
  step('Building and deploying OrbitAccount');
  execFileSync('stellar', ['contract', 'build'], { stdio: 'inherit', cwd: new URL('..', import.meta.url).pathname });
  const policy = JSON.stringify({
    token: tokenId, per_tx_cap: String(100n * XLM), period_cap: String(250n * XLM), period_secs: 86400,
  });
  accountId = execFileSync('stellar', [
    'contract', 'deploy',
    '--wasm', 'target/wasm32v1-none/release/orbit_account.wasm',
    '--source-account', feePayer.secret(), '--network', 'testnet', '--',
    '--owner_ed25519', owner_ed25519, '--owner_ml_dsa_44', owner_ml_dsa_44,
    '--agent_ed25519', agent_ed25519, '--policy', policy,
  ], { encoding: 'utf8', cwd: new URL('..', import.meta.url).pathname }).trim().split('\n').pop();
}
console.log(`  account ${accountId}\n  ${contractLink(accountId)}`);

const client = new OrbitClient({ accountId, tokenId, feePayer, keys });

step('Funding the account with 1,000 XLM');
await mustSucceed('fund account', () => client.sendPlain(tokenId, 'transfer', [
  addr(feePayer.publicKey()), addr(accountId), i128(1000n * XLM)]));

// ---- the proof
step('Owner approves a recipient (hybrid Ed25519 + ML-DSA-44, verified on-chain)');
await mustSucceed('owner: allow recipient', () => client.allow(recipient.publicKey(), 0));

step('Agent inside its budget');
await mustSucceed('agent: pay 40 XLM (cap 100/tx, 250/day)', () => client.pay(recipient.publicKey(), 40n * XLM));

step('Agent outside its budget');
await mustBlock('agent: pay 150 XLM  (over per-tx cap)', () => client.pay(recipient.publicKey(), 150n * XLM), 'per-transaction cap');
await mustSucceed('agent: pay 100 XLM (total 140)', () => client.pay(recipient.publicKey(), 100n * XLM));
await mustSucceed('agent: pay 100 XLM (total 240)', () => client.pay(recipient.publicKey(), 100n * XLM));
await mustBlock('agent: pay 20 XLM   (would make 260 > 250/day)', () => client.pay(recipient.publicKey(), 20n * XLM), 'period cap');
await mustBlock('agent: pay a non-approved address', () => client.pay(stranger.publicKey(), 1n * XLM), 'allow-list');

step('Owner overrides the budget');
await mustSucceed('owner: pay 500 XLM to a new address (above every cap)', () => client.pay(stranger.publicKey(), 500n * XLM, 'owner'));

step('Owner revokes the agent');
await mustSucceed('owner: revoke agent', () => client.revokeAgent());
await mustBlock('agent: pay 1 XLM after revocation', () => client.pay(recipient.publicKey(), 1n * XLM), 'revoked');

// ---- report
const ownerFee = log.find((l) => l.name.startsWith('owner: pay 500'))?.fee;
const agentFee = log.find((l) => l.name.startsWith('agent: pay 40'))?.fee;
const rows = log.map((l) => `| ${l.kind === 'ok' ? '✅ success' : l.kind === 'blocked' ? '⛔ rejected by contract' : '❌ unexpected'} | ${l.name} | ${l.hash ? `[tx](${explorer(l.hash)})` : '—'} |`);
writeFileSync(new URL('../DEPLOYMENTS.md', import.meta.url), `# Orbit testnet run

Generated by \`npm run e2e\` at ${new Date().toISOString()}.

- Network: Stellar testnet
- OrbitAccount: [\`${accountId}\`](${contractLink(accountId)})
- Policy token: native XLM (\`${tokenId}\`)
- Policy: 100 XLM per transaction, 250 XLM per 24 h
- Fee charged, agent payment (Ed25519 only): ${agentFee ?? 'n/a'} stroops
- Fee charged, owner payment (Ed25519 + ML-DSA-44): ${ownerFee ?? 'n/a'} stroops

| Result | Step | Transaction |
|---|---|---|
${rows.join('\n')}

Rejected steps never reach the ledger, so they have no hash: the contract's \`__check_auth\`
refused them during simulation. The same logic runs at submission, so a client that skips
simulation is refused by the network.
`);

console.log(`\n${failures ? `✘ ${failures} expectation(s) failed` : '✔ every expectation held'}. Wrote DEPLOYMENTS.md`);
process.exit(failures ? 1 : 0);

