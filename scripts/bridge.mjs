#!/usr/bin/env node
// Fund a OrbitAccount from another chain with USDC via Circle CCTP V2.
//   EVM_PRIVATE_KEY=0x... SOURCE_SECRET=S... ACCOUNT_ID=C... \
//   node bridge.mjs fund <amount-usdc> [--chain base-sepolia]
// Burns USDC on the EVM chain, waits for Circle's attestation, then calls
// mint_and_forward on Stellar's CctpForwarder, which pays the USDC into the account.
import { Keypair } from '@stellar/stellar-sdk';
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as chains from 'viem/chains';
import { OrbitClient, TESTNET } from './lib/client.mjs';
import { EVM_CHAINS } from './lib/cctp.mjs';
import { bridgeUsdc } from './lib/bridge-flow.mjs';

const need = (n) => process.env[n] ?? (() => { throw new Error(`Set ${n}`); })();

async function main() {
  const [cmd, amount, ...rest] = process.argv.slice(2);
  if (cmd !== 'fund' || !amount) {
    console.log('usage: node bridge.mjs fund <amount-usdc> [--chain base-sepolia|ethereum-sepolia|arbitrum-sepolia]');
    return;
  }
  const chainName = rest[rest.indexOf('--chain') + 1] ?? 'base-sepolia';
  const cfg = EVM_CHAINS[chainName];
  if (!cfg) throw new Error(`unknown chain; choose one of ${Object.keys(EVM_CHAINS).join(', ')}`);
  const chain = chains[cfg.viem];
  const transport = http(process.env.EVM_RPC_URL);
  const stellar = new OrbitClient({
    accountId: need('ACCOUNT_ID'), tokenId: TESTNET.usdcSac, feePayer: Keypair.fromSecret(need('SOURCE_SECRET')),
  });
  await bridgeUsdc({
    chainName, amount, stellar,
    pub: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ account: privateKeyToAccount(need('EVM_PRIVATE_KEY')), chain, transport }),
    maxFee: BigInt(process.env.MAX_FEE ?? 500),
    log: (m) => console.log(m),
  });
  console.log('USDC balance of account (7 decimals):', (await stellar.balance()).toString());
}
main().catch((e) => { console.error(e.message); process.exit(1); });
