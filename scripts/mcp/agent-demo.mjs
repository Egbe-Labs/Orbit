#!/usr/bin/env node
// Scripted "agent" that talks to the Orbit MCP server over stdio, the same way an LLM client would.
// It is NOT an LLM: it shows the tool protocol and how a refusal comes back to the agent.
//   ORBIT_MOCK=1 node mcp/agent-demo.mjs                (no network, in-memory stand-in)
//   ACCOUNT_ID=.. AGENT_SECRET=.. SOURCE_SECRET=.. node mcp/agent-demo.mjs   (real testnet account)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const to = process.env.RECIPIENT ?? 'GALLOWED';
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL('./server.mjs', import.meta.url).pathname],
  env: { ...process.env },
});
const c = new Client({ name: 'demo-agent', version: '0.1.0' });
await c.connect(transport);
const call = async (name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  console.log(`${r.isError ? '⛔' : '✔'} ${name}(${JSON.stringify(args)})\n   ${r.content[0].text}`);
  return r;
};

console.log('tools:', (await c.listTools()).tools.map((t) => t.name).join(', '), '\n');
await call('orbit_budget');
await call('orbit_pay', { to, amount: 40 });
await call('orbit_pay', { to, amount: 150 });   // over per-payment cap
await call('orbit_pay', { to, amount: 100 });
await call('orbit_pay', { to, amount: 100 });
await call('orbit_pay', { to, amount: 20 });    // over period cap
await call('orbit_budget');
await c.close();
