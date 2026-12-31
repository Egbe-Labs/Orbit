#!/usr/bin/env node
// Orbit MCP server: gives an AI agent three tools to spend from an OrbitAccount.
// The server holds ONLY the agent key (AGENT_SECRET). The owner keys are never loaded here,
// so even a fully compromised agent host can only spend inside the on-chain budget.
//
// Env: ACCOUNT_ID, AGENT_SECRET, SOURCE_SECRET (fee payer), TOKEN_ID (optional), RPC_URL (optional)
//      ORBIT_MOCK=1  run against an in-memory stand-in (protocol demo only, NOT the contract)
import { Keypair } from '@stellar/stellar-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { OrbitClient, TESTNET } from '../lib/client.mjs';

const UNIT = 10_000_000n; // 7 decimals
const fmt = (n) => (Number(n) / Number(UNIT)).toString();
const toUnits = (x) => BigInt(Math.round(x * Number(UNIT)));

function mockClient() {
  let spent = 0n; const perTx = 100n * UNIT; const period = 250n * UNIT; const allowed = new Set(['GALLOWED']);
  return {
    mock: true,
    async status() { return { policy: { per_tx_cap: perTx, period_cap: period }, remaining: period - spent }; },
    async balance() { return 1000n * UNIT - spent; },
    async pay(to, amt) {
      if (!allowed.has(to)) throw new Error('Rejected by policy: recipient is not on the allow-list');
      if (amt > perTx) throw new Error('Rejected by policy: over the per-transaction cap');
      if (spent + amt > period) throw new Error('Rejected by policy: over the account period cap');
      spent += amt; return { hash: 'MOCK' + spent };
    },
  };
}

function realClient() {
  const need = (n) => process.env[n] ?? (() => { throw new Error(`Set ${n}`); })();
  return new OrbitClient({
    accountId: need('ACCOUNT_ID'),
    tokenId: process.env.TOKEN_ID ?? TESTNET.usdcSac,
    feePayer: Keypair.fromSecret(need('SOURCE_SECRET')),
    keys: { agent: Keypair.fromSecret(need('AGENT_SECRET')) },
    rpcUrl: process.env.RPC_URL ?? TESTNET.rpcUrl,
  });
}

const client = process.env.ORBIT_MOCK ? mockClient() : realClient();
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });

const server = new McpServer({ name: 'orbit', version: '0.1.0' });

server.registerTool('orbit_budget', {
  description: 'Show how much you may still spend, your per-payment cap and the account balance. Check this before paying.',
  inputSchema: {},
}, async () => {
  const { policy, remaining } = await client.status();
  const bal = await client.balance();
  return text(`Per-payment cap: ${fmt(policy.per_tx_cap)}. Remaining this period: ${fmt(remaining)}. Account balance: ${fmt(bal)}.`);
});

server.registerTool('orbit_pay', {
  description: 'Pay an approved recipient from the Orbit account. The contract enforces your limits; if it refuses, '
    + 'do NOT retry with a different split or address. Tell the human owner and ask them to approve.',
  inputSchema: {
    to: z.string().describe('Recipient Stellar address (G...) that the owner has approved'),
    amount: z.number().positive().describe('Amount in token units, e.g. 12.5'),
  },
}, async ({ to, amount }) => {
  try {
    const r = await client.pay(to, toUnits(amount), 'agent');
    return text(`Paid ${amount} to ${to}. Transaction ${r.hash}.`);
  } catch (e) {
    const who = client.mock ? 'the mock stand-in (demo only)' : 'the on-chain policy, not by this server';
    return text(`${e.message}. Blocked by ${who}. Ask the owner to approve or raise the limit.`, true);
  }
});

await server.connect(new StdioServerTransport());
