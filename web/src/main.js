import './polyfill.js';
import './style.css';
import { SimAccount, fromUnits, toUnits, PolicyError } from './sim.js';

const $ = (s, r = document) => r.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== false && k != null) e.append(k instanceof Node ? k : document.createTextNode(k));
  return e;
};
const svg = (html) => { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; };

// ---- remittance corridors. Rates are illustrative placeholders: the user edits them.
const CORRIDORS = {
  Nigeria: { cur: 'NGN', rate: 1500 }, Kenya: { cur: 'KES', rate: 129 }, Ghana: { cur: 'GHS', rate: 12 },
  Philippines: { cur: 'PHP', rate: 58 }, India: { cur: 'INR', rate: 85 }, Mexico: { cur: 'MXN', rate: 18.5 },
};
const fakeAddr = () => 'G' + Array.from(crypto.getRandomValues(new Uint8Array(55)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b % 32]).join('');
const short = (a) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);
const fmt = (u, d = 2) => fromUnits(u).toLocaleString(undefined, { maximumFractionDigits: d });
const money = (n) => `$${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

const app = { mode: 'sim', backend: null, view: 'overview', log: [], busy: false, state: null, error: '', live: null, family: [], prices: [], rates: {} };
const NAV = [['overview', '◉', 'Overview'], ['send', '➤', 'Send money home'], ['trade', '⇄', 'Trade'], ['fund', '⇩', 'Fund account'], ['security', '⛨', 'Security & rules']];

function newSim() {
  app.backend = new SimAccount({ perTx: 300, period: 1000, windowSecs: 30 * 86400, balance: 0 });
  app.log = []; app.family = []; app.prices = [];
  note('info', 'Orbit account created', 'Agent can spend up to $300 per payment and $1,000 per month. You approve anything bigger with a quantum-safe signature.');
}
function note(kind, title, detail = '') { app.log.unshift({ kind, title, detail }); }
const nameOfAddr = (a) => app.family.find((f) => f.addr === a)?.name ?? short(a);

async function act(title, fn, { okDetail, quiet } = {}) {
  if (app.busy) return null;
  app.busy = true; app.error = ''; render();
  let result = null;
  try {
    result = await fn();
    const bits = [];
    if (result?.mode === 'owner') bits.push(`Owner signed with Ed25519 (${result.edBytes} B) + ML-DSA-44 (${result.pqBytes} B) in ${result.ms.toFixed(0)} ms`);
    if (result?.hash) bits.push(`tx ${result.hash}`);
    if (!quiet) note('ok', title, [okDetail, ...bits].filter(Boolean).join(' · '));
  } catch (e) {
    note('bad', `Blocked: ${title}`, e instanceof PolicyError || /policy|reverted|insufficient/i.test(e.message) ? e.message : `Error: ${e.message}`);
    result = null;
  } finally {
    app.busy = false;
    await refresh();
  }
  return result;
}

async function refresh() {
  try {
    app.state = await app.backend.state();
    if (app.state.price) { const last = app.prices.at(-1); if (last !== app.state.price) app.prices.push(app.state.price); app.prices = app.prices.slice(-40); }
  } catch (e) { app.error = e.message; }
  render();
}
const rateFor = (m) => app.rates[m.country] ?? CORRIDORS[m.country].rate;

// ---------- guided story ----------
async function runStory() {
  if (app.mode !== 'sim' || app.busy) return;
  newSim(); await refresh();
  const b = app.backend;
  const pause = () => new Promise((r) => setTimeout(r, 650));
  const step = async (t, fn, d) => { await act(t, fn, { okDetail: d }); await pause(); };
  await step('Fund $1,500 from Base Sepolia (Circle CCTP)', () => b.fund('base-sepolia', 1500, (s) => note('info', s), 450), 'Native USDC burned on Base, minted on Stellar');
  const mum = { name: 'Mum', country: 'Nigeria', addr: fakeAddr(), monthly: 250 };
  const tunde = { name: 'Tunde (school fees)', country: 'Nigeria', addr: fakeAddr(), monthly: 120 };
  for (const m of [mum, tunde]) { app.family.push(m); await step(`Add ${m.name}: $${m.monthly} a month`, () => b.allow(m.addr, m.monthly)); }
  await step('Turn on trading: only buy XLM at 3.0 per $1 or better', () => b.enableTrading({ buyMin: 3, sellMin: 0.25 }));
  await step('Autopilot sends Mum $250', () => b.pay('agent', mum.addr, 250), 'Settles in about one ledger');
  await step('Autopilot tries to send Mum $50 more', () => b.pay('agent', mum.addr, 50));
  await step('Autopilot buys $100 of XLM', () => b.swap('agent', 'buy', 100, 1));
  b.movePrice(-35); await refresh();
  await step('XLM jumps in price; autopilot tries to buy $50 more', () => b.swap('agent', 'buy', 50, 1), 'The owner’s price floor stopped it');
  await step('Autopilot tries to send $900', () => b.pay('agent', mum.addr, 900));
  await step('You approve a $900 payment with a quantum-safe signature', () => b.pay('owner', mum.addr, 900), 'No caps apply once the owner signs');
  await step('You revoke the autopilot', () => b.revokeAgent());
  await step('Autopilot tries to send Tunde $1', () => b.pay('agent', tunde.addr, 1));
}

// ---------- shared bits ----------
function ring(pct, label, sub) {
  const r = 52, c = 2 * Math.PI * r, off = c * (1 - Math.max(0, Math.min(1, pct)));
  return h('div', { class: 'ring' },
    svg(`<svg width="132" height="132"><defs><linearGradient id="rg" x1="0" x2="1"><stop offset="0" stop-color="#7b8cff"/><stop offset="1" stop-color="#56d3ff"/></linearGradient></defs><circle cx="66" cy="66" r="${r}" stroke="#1a2345" stroke-width="12" fill="none"/><circle cx="66" cy="66" r="${r}" stroke="url(#rg)" stroke-width="12" fill="none" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${off}" style="transition:stroke-dashoffset .6s"/></svg>`),
    h('div', { class: 'c' }, h('b', {}, label), h('span', {}, sub)));
}
function spark(vals) {
  if (vals.length < 2) return h('div', { class: 'empty' }, 'Price history appears as the market moves.');
  const w = 300, hh = 70, lo = Math.min(...vals), hi = Math.max(...vals), sp = hi - lo || 1;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${hh - 6 - ((v - lo) / sp) * (hh - 12)}`).join(' ');
  return svg(`<svg class="spark" viewBox="0 0 ${w} ${hh}" preserveAspectRatio="none"><polyline fill="none" stroke="#56d3ff" stroke-width="2.5" points="${pts}"/></svg>`);
}
const statCard = (l, v, small = '') => h('div', { class: 'card stat' }, h('div', { class: 'v' }, v, small ? h('small', {}, ` ${small}`) : null), h('div', { class: 'l' }, l));
const num = (id) => Number($('#' + id).value);
const ownerNote = 'Owner actions need both an Ed25519 and an ML-DSA-44 signature, so they stay safe even if one scheme is broken.';

// ---------- views ----------
function viewOverview() {
  const s = app.state;
  const pct = s.policy.period > 0n ? Number(s.remaining) / Number(s.policy.period) : 0;
  return h('div', {},
    h('div', { class: 'hero' },
      ring(pct, money(fromUnits(s.remaining)), 'left this month'),
      h('div', { class: 't' },
        h('h1', {}, 'Your money, on autopilot, with a hard ceiling.'),
        h('p', { class: 'sub', style: 'margin:0' }, 'Orbit is a smart account on Stellar. An autopilot key sends family allowances and makes trades for you, but it can never spend past the limits you set. Anything bigger needs your quantum-safe approval.'),
        h('div', { class: 'btns' },
          app.mode === 'sim' ? h('button', { class: 'b go', disabled: app.busy, onclick: runStory }, '▶ Watch the story (15 s)') : null,
          h('button', { class: 'b', onclick: () => go('send') }, 'Send money home'),
          h('button', { class: 'b', onclick: () => go('trade') }, 'Open trade desk')))),
    h('div', { class: 'grid g3', style: 'margin-bottom:16px' },
      statCard('USDC in your account', money(fromUnits(s.balance))),
      statCard('XLM held', fmt(s.xlm, 2), 'XLM'),
      statCard('Autopilot', h('span', { class: `pill ${s.agentActive ? 'ok' : 'bad'}` }, s.agentActive ? 'active' : 'revoked')),
      statCard('Per-payment limit', money(fromUnits(s.policy.perTx)))),
    h('div', { class: 'card' }, h('h2', {}, 'How Orbit keeps you safe'),
      h('div', { class: 'steps' },
        h('div', { class: 'step' }, h('b', {}, '1 · Autopilot key'), h('span', {}, 'One Ed25519 key for your bot. It can only send to people you listed, only up to their allowance, and trade only where you allow.')),
        h('div', { class: 'step' }, h('b', {}, '2 · Your hybrid key'), h('span', {}, 'You sign big moves with Ed25519 and ML-DSA together. Quantum computers breaking one scheme still cannot move your money.')),
        h('div', { class: 'step' }, h('b', {}, '3 · One kill switch'), h('span', {}, 'Revoke the autopilot in one signed call. Everything it could do stops immediately.')))),
    app.mode === 'sim' ? simControls() : null,
  );
}

function simControls() {
  return h('div', { class: 'card', style: 'margin-top:16px' }, h('h2', {}, 'Simulator controls'),
    h('div', { class: 'btns', style: 'margin-top:0' },
      h('button', { class: 'b', disabled: app.busy, onclick: () => { app.backend.advance(30 * 86400); note('info', 'A month passes', 'Monthly budgets and allowances reset'); refresh(); } }, '+1 month'),
      h('button', { class: 'b', disabled: app.busy, onclick: () => { newSim(); refresh(); } }, 'Reset')),
    h('div', { class: 'note' }, 'The simulator mirrors the contract’s rules and uses real Ed25519 and ML-DSA signatures in your browser. Connect a deployed account under “Live testnet” to use the real contract.'));
}

function viewSend() {
  const s = app.state;
  const add = h('div', { class: 'card' }, h('h2', {}, 'Add a family member'),
    h('div', { class: 'two' },
      h('div', {}, h('label', {}, 'Name'), h('input', { id: 'n-name', placeholder: 'Mum' })),
      h('div', {}, h('label', {}, 'Country'), h('select', { id: 'n-country' }, Object.keys(CORRIDORS).map((c) => h('option', { value: c }, c))))),
    h('div', { class: 'two' },
      h('div', {}, h('label', {}, 'Stellar address'), h('input', { id: 'n-addr', placeholder: app.mode === 'sim' ? 'Leave blank to generate one' : 'G… or C…' })),
      h('div', {}, h('label', {}, 'Monthly allowance (USD)'), h('input', { id: 'n-amt', type: 'number', value: '200', min: '1' }))),
    h('div', { class: 'btns' }, h('button', { class: 'b owner', disabled: app.busy, onclick: () => {
      const m = { name: $('#n-name').value.trim() || 'Family', country: $('#n-country').value, addr: $('#n-addr').value.trim() || (app.mode === 'sim' ? fakeAddr() : ''), monthly: num('n-amt') };
      if (!m.addr) { app.error = 'Enter their Stellar address'; return render(); }
      act(`Add ${m.name}: $${m.monthly} a month`, () => app.backend.allow(m.addr, m.monthly)).then((r) => { if (r) { app.family.push(m); render(); } });
    } }, 'Add with my signature')),
    h('div', { class: 'note' }, ownerNote));

  const list = h('div', { class: 'card' }, h('h2', {}, 'Family'),
    app.family.length === 0 ? h('div', { class: 'empty' }, 'Nobody yet. Add someone and set a monthly allowance. The autopilot can only send to people on this list.') :
    app.family.map((m) => {
      const r = s.recipients.find((x) => x.addr === m.addr);
      const used = r ? fromUnits(r.spent) : 0, cap = m.monthly, pct = Math.min(100, (used / cap) * 100);
      const rate = rateFor(m), cur = CORRIDORS[m.country].cur;
      return h('div', { class: 'fam' },
        h('div', { class: 'av' }, m.name[0].toUpperCase()),
        h('div', { class: 'm' }, h('div', { class: 'n' }, m.name), h('div', { class: 's' }, `${m.country} · ${money(used)} of ${money(cap)} sent this month · ≈ ${(cap * rate).toLocaleString(undefined, { maximumFractionDigits: 0 })} ${cur}/mo`),
          h('div', { class: `bar ${pct > 85 ? 'warn' : ''}` }, h('i', { style: `width:${pct}%` }))),
        h('button', { class: 'b sm', disabled: app.busy, onclick: () => { $('#s-who').value = m.addr; render(); } }, 'Select'));
    }));

  const sel = app.family[0];
  const form = h('div', { class: 'card' }, h('h2', {}, 'Send money'),
    h('label', {}, 'To'), h('select', { id: 's-who' }, app.family.map((m) => h('option', { value: m.addr }, m.name))),
    h('div', { class: 'two' },
      h('div', {}, h('label', {}, 'Amount (USD)'), h('input', { id: 's-amt', type: 'number', value: '100', min: '1' })),
      h('div', {}, h('label', {}, 'Exchange rate (edit to today’s)'), h('input', { id: 's-rate', type: 'number', value: sel ? rateFor(sel) : 0, min: '0', onchange: () => { const m = app.family.find((x) => x.addr === $('#s-who').value); if (m) { app.rates[m.country] = num('s-rate'); render(); } } }))),
    (() => { const m = app.family.find((x) => x.addr === ($('#s-who')?.value || sel?.addr)); const a = Number($('#s-amt')?.value || 100);
      return m ? h('div', { class: 'quote' }, `${money(a)} → `, h('b', {}, `${(a * rateFor(m)).toLocaleString(undefined, { maximumFractionDigits: 0 })} ${CORRIDORS[m.country].cur}`), ' at your rate. They get it in about one ledger and can cash out through a Stellar ramp such as MoneyGram. Rates here are illustrative and editable.') : null; })(),
    h('div', { class: 'btns' },
      h('button', { class: 'b go', disabled: app.busy || !sel, onclick: () => { const to = $('#s-who').value, a = num('s-amt'); act(`Autopilot sends ${money(a)} to ${nameOfAddr(to)}`, () => app.backend.pay('agent', to, a)); } }, 'Send with autopilot'),
      h('button', { class: 'b owner', disabled: app.busy || !sel, onclick: () => { const to = $('#s-who').value, a = num('s-amt'); act(`You approve ${money(a)} to ${nameOfAddr(to)}`, () => app.backend.pay('owner', to, a), { okDetail: 'No limits apply to the owner' }); } }, 'Approve myself (any amount)')),
    h('div', { class: 'note' }, 'Autopilot sends are checked against the allowance, the per-payment limit and the monthly budget. Over any of them, only your hybrid signature works.'));

  const auto = h('div', { class: 'card' }, h('h2', {}, 'Monthly autopilot'),
    h('p', { style: 'margin:0 0 6px' }, 'Send every allowance on schedule from a server or a cron job. Even if that machine is hacked, it cannot send more than the allowances.'),
    app.mode === 'sim' ? h('div', { class: 'btns' }, h('button', { class: 'b go', disabled: app.busy || !app.family.length, onclick: async () => {
      app.backend.advance(30 * 86400); note('info', 'A month passes', 'Time to send this month’s allowances'); await refresh();
      for (const m of app.family) await act(`Autopilot sends ${m.name} ${money(m.monthly)}`, () => app.backend.pay('agent', m.addr, m.monthly));
    } }, 'Run next month’s allowances')) : h('div', { class: 'mono' }, 'node scripts/orbit.mjs remit family.json   # run from cron'));

  return h('div', {}, h('h1', {}, 'Send money home'), h('p', { class: 'sub' }, 'Pay family in dollars on Stellar with a monthly allowance for each person. No surprise transfers: the autopilot can only do what you listed.'),
    h('div', { class: 'grid g2' }, h('div', {}, list, add), h('div', {}, form, auto)));
}

function viewTrade() {
  const s = app.state, t = s.trading;
  const rules = h('div', { class: 'card' }, h('h2', {}, 'Trading rules (owner)'),
    h('div', { class: 'row' }, 'Status', h('span', { class: `pill ${t.enabled ? 'ok' : 'warn'}` }, t.enabled ? 'autopilot may trade XLM' : 'trading off')),
    app.mode === 'live' ? h('div', {}, h('label', {}, 'DEX router contract (Soroswap-style)'), h('input', { id: 't-router', value: app.backend.trade?.router ?? '' }),
      h('label', {}, 'Asset contract (e.g. XLM)'), h('input', { id: 't-asset', value: app.backend.trade?.asset ?? '' }),
      h('div', { class: 'btns', style: 'margin-top:8px' }, h('button', { class: 'b sm', onclick: () => { app.backend.trade = { router: $('#t-router').value.trim(), asset: $('#t-asset').value.trim() }; refresh(); } }, 'Use these'))) : null,
    h('div', { class: 'two' },
      h('div', {}, h('label', {}, 'Buy floor: at least this many XLM per $1'), h('input', { id: 't-buy', type: 'number', step: '0.1', value: t.enabled ? fromUnits(t.buyMin) : 3 })),
      h('div', {}, h('label', {}, 'Sell floor: at least this many USD per XLM'), h('input', { id: 't-sell', type: 'number', step: '0.01', value: t.enabled ? fromUnits(t.sellMin) : 0.25 }))),
    h('div', { class: 'btns' },
      h('button', { class: 'b owner', disabled: app.busy, onclick: () => act('You set the trading rules', () => app.backend.enableTrading({ buyMin: num('t-buy'), sellMin: num('t-sell') })) }, t.enabled ? 'Update rules' : 'Turn on trading'),
      t.enabled ? h('button', { class: 'b danger', disabled: app.busy, onclick: () => act('You turn trading off', () => app.backend.disableTrading()) }, 'Turn off') : null),
    h('div', { class: 'note' }, 'The buy floor is a limit price: the autopilot cannot accept fewer XLM per dollar than this, so it will not buy when XLM is too expensive. Buys also use the same per-payment and monthly limits as payments. Output always returns to your account. ' + ownerNote));

  const live = app.mode === 'live';
  const ticket = h('div', { class: 'card' }, h('h2', {}, 'Autopilot trade ticket'),
    h('div', { class: 'two' },
      h('div', {}, h('label', {}, 'Side'), h('select', { id: 'x-side' }, h('option', { value: 'buy' }, 'Buy XLM with USDC'), h('option', { value: 'sell' }, 'Sell XLM for USDC'))),
      h('div', {}, h('label', {}, 'Amount to spend'), h('input', { id: 'x-amt', type: 'number', value: '100', min: '1' }))),
    live ? h('div', {}, h('label', {}, 'Minimum to receive'), h('input', { id: 'x-min', type: 'number', value: '', min: '0' }))
         : h('div', {}, h('label', {}, 'Slippage tolerance %'), h('input', { id: 'x-slip', type: 'number', value: '1', min: '0.1', step: '0.1' })),
    (() => { if (live || !s.price) return null; const side = $('#x-side')?.value ?? 'buy', a = Number($('#x-amt')?.value ?? 100); const q = fromUnits(app.backend.quote(side, toUnits(a)));
      return h('div', { class: 'quote' }, `${a} ${side === 'buy' ? 'USDC' : 'XLM'} → about `, h('b', {}, `${q.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${side === 'buy' ? 'XLM' : 'USDC'}`)); })(),
    h('div', { class: 'btns' }, h('button', { class: 'b go', disabled: app.busy, onclick: () => { const side = $('#x-side').value, a = num('x-amt');
      act(`Autopilot ${side === 'buy' ? 'buys XLM with' : 'sells'} ${a} ${side === 'buy' ? 'USDC' : 'XLM'}`, () => live ? app.backend.swap('agent', side, a, 0, num('x-min')) : app.backend.swap('agent', side, a, num('x-slip')), { okDetail: 'Output returned to your account' }); } }, 'Trade as autopilot')),
    h('div', { class: 'note' }, 'The router, the asset, the deadline (at most 1 h) and the price floor are all enforced by the contract, not by the bot.'));

  const market = h('div', { class: 'card' }, h('h2', {}, 'Market'),
    live ? h('div', { class: 'empty' }, 'Live prices come from your DEX. Holdings: ' + fmt(s.xlm, 2) + ' XLM') :
    h('div', {}, h('div', { class: 'stat' }, h('div', { class: 'v' }, s.price.toFixed(3), h('small', {}, ' XLM per $1')), h('div', { class: 'l' }, 'Simulated pool price')),
      spark(app.prices),
      h('div', { class: 'row' }, 'Your XLM', h('b', {}, fmt(s.xlm, 2))), h('div', { class: 'row' }, 'Your USDC', h('b', {}, money(fromUnits(s.balance)))),
      h('div', { class: 'btns' }, h('button', { class: 'b sm', onclick: () => { app.backend.movePrice(-10); note('info', 'XLM gets 10% more expensive', 'Fewer XLM per dollar'); refresh(); } }, 'XLM +10%'),
        h('button', { class: 'b sm', onclick: () => { app.backend.movePrice(+10); note('info', 'XLM gets cheaper', 'More XLM per dollar'); refresh(); } }, 'XLM −10%'))));

  return h('div', {}, h('h1', {}, 'Trade desk'), h('p', { class: 'sub' }, 'Let a bot trade for you without handing it your wallet. You decide where it can trade, what it can trade, and the worst price it may accept.'),
    h('div', { class: 'grid g2' }, h('div', {}, market, rules), h('div', {}, ticket)));
}

function viewFund() {
  return h('div', {}, h('h1', {}, 'Fund from any chain'), h('p', { class: 'sub' }, 'Bring USDC from Base, Ethereum or Arbitrum. Circle’s CCTP burns it there and mints native USDC on Stellar straight into your account.'),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h2', {}, 'Bridge USDC'),
        h('div', { class: 'two' },
          h('div', {}, h('label', {}, 'From'), h('select', { id: 'f-chain' }, h('option', { value: 'base-sepolia' }, 'Base Sepolia'), h('option', { value: 'ethereum-sepolia' }, 'Ethereum Sepolia'), h('option', { value: 'arbitrum-sepolia' }, 'Arbitrum Sepolia'))),
          h('div', {}, h('label', {}, 'USDC'), h('input', { id: 'f-amt', type: 'number', value: '500', min: '1' }))),
        h('div', { class: 'btns' }, h('button', { class: 'b go', disabled: app.busy, onclick: () => { const c = $('#f-chain').value, a = num('f-amt'); act(`Fund $${a} from ${c}`, () => app.backend.fund(c, String(a), (x) => { note('info', x); render(); }), { okDetail: app.mode === 'sim' ? 'Simulated CCTP flow' : 'Minted by the Stellar CctpForwarder' }); } }, 'Burn and mint')),
        h('div', { class: 'note' }, app.mode === 'sim' ? 'Simulated here. Live mode uses your EVM wallet.' : 'Uses MetaMask to burn test USDC, waits for Circle’s attestation, then mints into your account.')),
      h('div', { class: 'card' }, h('h2', {}, 'What happens'), h('div', { class: 'steps' },
        h('div', { class: 'step' }, h('b', {}, '1 · Burn'), h('span', {}, 'depositForBurnWithHook on the source chain, destination domain 27 (Stellar).')),
        h('div', { class: 'step' }, h('b', {}, '2 · Attest'), h('span', {}, 'Circle signs the burn. Takes seconds to minutes.')),
        h('div', { class: 'step' }, h('b', {}, '3 · Mint'), h('span', {}, 'mint_and_forward on Stellar pays the USDC into your Orbit account.'))))));
}

function viewSecurity() {
  const s = app.state;
  return h('div', {}, h('h1', {}, 'Security & rules'), h('p', { class: 'sub' }, 'Every limit below is enforced on-chain by the account contract. The autopilot cannot change any of them.'),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h2', {}, 'Spending limits'),
        h('div', { class: 'two' },
          h('div', {}, h('label', {}, 'Per payment (USD)'), h('input', { id: 'p-tx', type: 'number', value: fromUnits(s.policy.perTx) })),
          h('div', {}, h('label', {}, 'Per month (USD)'), h('input', { id: 'p-per', type: 'number', value: fromUnits(s.policy.period) }))),
        h('div', { class: 'btns' },
          h('button', { class: 'b owner', disabled: app.busy, onclick: () => act('You update the limits', () => app.backend.setPolicy({ perTx: num('p-tx'), period: num('p-per'), windowSecs: s.policy.windowSecs })) }, 'Update limits'),
          h('button', { class: 'b danger', disabled: app.busy, onclick: () => act('You revoke the autopilot', () => app.backend.revokeAgent()) }, 'Revoke autopilot')),
        h('div', { class: 'row', style: 'margin-top:14px' }, 'Autopilot', h('span', { class: `pill ${s.agentActive ? 'ok' : 'bad'}` }, s.agentActive ? 'active' : 'revoked')),
        h('div', { class: 'row' }, 'Left this month', h('b', {}, money(fromUnits(s.remaining)))),
        h('div', { class: 'note' }, ownerNote),
        h('div', { class: 'btns' }, h('button', { class: 'b danger sm', disabled: app.busy, onclick: () => act('Autopilot tries to give itself a recipient', () => app.backend.adminAsAgent(fakeAddr())) }, 'Test: autopilot tries an admin call'))),
      h('div', { class: 'card' }, h('h2', {}, 'Two keys, two powers'),
        h('div', { class: 'row' }, 'Autopilot', h('span', { class: 'pill ok' }, 'Ed25519 · limited')),
        h('div', { class: 'row' }, 'You (owner)', h('span', { class: 'pill pq' }, 'Ed25519 + ML-DSA-44 · unlimited')),
        h('div', { class: 'note' }, 'An owner approval carries a 64-byte Ed25519 signature and a 2,420-byte ML-DSA-44 signature over the same payload. Both must verify on-chain. ML-DSA is NIST’s post-quantum standard, verified by a host function added in Stellar’s Protocol 30 upgrade.')),
      h('div', { class: 'card', style: 'grid-column:1/-1' }, h('h2', {}, 'Allow-listed recipients'),
        s.recipients.length === 0 ? h('div', { class: 'empty' }, 'None. The autopilot cannot pay anyone.') :
        h('table', {}, h('tr', {}, h('th', {}, 'Recipient'), h('th', { class: 'r' }, 'Monthly cap'), h('th', { class: 'r' }, 'Used'), h('th', {})),
          s.recipients.map((r) => h('tr', {}, h('td', {}, nameOfAddr(r.addr)), h('td', { class: 'r' }, r.cap > 0n ? money(fromUnits(r.cap)) : 'none'), h('td', { class: 'r' }, money(fromUnits(r.spent))),
            h('td', { class: 'r' }, h('button', { class: 'b sm danger', disabled: app.busy, onclick: () => act(`You remove ${nameOfAddr(r.addr)}`, () => app.backend.revoke(r.addr)).then(() => { app.family = app.family.filter((m) => m.addr !== r.addr); render(); }) }, 'Remove'))))))
    ));
}

function liveForm() {
  const L = app.live ?? {};
  const f = (id, label, ph, type = 'text') => h('div', {}, h('label', {}, label), h('input', { id, type, placeholder: ph, value: L[id] ?? '' }));
  return h('div', {}, h('h1', {}, 'Connect a live account'), h('p', { class: 'sub' }, 'Drive a deployed Orbit account on Stellar testnet.'),
    h('div', { class: 'card', style: 'max-width:640px' },
      h('div', { class: 'banner' }, 'Testnet only. Secrets stay in this page’s memory and leave only as signed transactions. Do not paste mainnet keys. Run the app locally (npm run dev in web/); hosted previews block network calls.'),
      f('l-acc', 'Orbit account contract ID', 'C…'), f('l-tok', 'Policy token (blank = testnet USDC)', 'C…'),
      f('l-fee', 'Fee payer secret (funded testnet account)', 'S…', 'password'),
      h('label', {}, 'Keys JSON (contents of scripts/.keys.json)'),
      h('input', { id: 'l-keys', type: 'password', placeholder: '{"ownerSecret":"S…","agentSecret":"S…","ownerPqSeed":"…"}' }),
      h('div', { class: 'btns' }, h('button', { class: 'b go', disabled: app.busy, onclick: connectLive }, 'Connect')),
      app.error ? h('div', { class: 'note', style: 'color:var(--bad)' }, app.error) : null));
}
async function connectLive() {
  try {
    const { LiveAccount } = await import('./live.js');
    app.live = { 'l-acc': $('#l-acc').value.trim() };
    app.backend = new LiveAccount({ accountId: $('#l-acc').value.trim(), tokenId: $('#l-tok').value.trim(), feePayerSecret: $('#l-fee').value.trim(), keysJson: $('#l-keys').value.trim() });
    app.log = []; app.error = ''; app.family = [];
    note('info', 'Connected', `Live on Stellar testnet: ${short(app.backend.id)}`);
    await refresh();
  } catch (e) { app.error = `Could not connect: ${e.message}. Check the contract ID, the S… fee payer secret and the keys JSON.`; render(); }
}

// ---------- shell ----------
function go(v) { app.view = v; render(); }
async function switchMode(m) {
  if (m === app.mode) return;
  app.mode = m; app.error = '';
  if (m === 'sim') { newSim(); await refresh(); } else { app.backend = null; app.state = null; app.log = []; render(); }
}
function render() {
  const keep = {}; document.querySelectorAll('input,select').forEach((el) => { if (el.id) keep[el.id] = el.value; });
  const active = document.activeElement?.id;
  const needsConnect = app.mode === 'live' && !app.backend?.client;
  let main;
  if (needsConnect) main = liveForm();
  else if (!app.state) main = h('div', { class: 'empty' }, app.error || 'Loading…');
  else main = { overview: viewOverview, send: viewSend, trade: viewTrade, fund: viewFund, security: viewSecurity }[app.view]();
  $('#app').replaceChildren(h('div', { class: 'shell' },
    h('nav', { class: 'nav' },
      h('div', { class: 'brand' }, h('div', { class: 'orb' }), 'Orbit'),
      NAV.map(([id, g, label]) => h('button', { class: app.view === id ? 'on' : '', onclick: () => go(id) }, h('span', { class: 'g' }, g), label)),
      h('div', { class: 'spacer' }),
      h('div', { class: 'mode' }, app.mode === 'sim' ? 'Simulator: runs in your browser' : 'Live: Stellar testnet',
        h('div', { class: 'seg' }, h('button', { class: app.mode === 'sim' ? 'on' : '', onclick: () => switchMode('sim') }, 'Simulator'), h('button', { class: app.mode === 'live' ? 'on' : '', onclick: () => switchMode('live') }, 'Live')))),
    h('main', { class: 'content' }, main),
    h('aside', { class: 'rail' }, h('div', { class: 'card' }, h('h2', {}, 'Activity'),
      h('div', { class: 'log' }, app.log.length === 0 ? h('div', { class: 'empty' }, 'Nothing yet.') :
        app.log.map((e) => h('div', { class: 'ev' }, h('div', { class: `dot ${e.kind}` }), h('div', {}, h('div', { class: 't' }, e.title), e.detail ? h('div', { class: 'd' }, e.detail) : null))))))));
  for (const [id, val] of Object.entries(keep)) { const el = document.getElementById(id); if (el && el.tagName !== 'BUTTON' && el.type !== 'file') el.value = val; }
  if (active) document.getElementById(active)?.focus();
}

newSim();
refresh();
