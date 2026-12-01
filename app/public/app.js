// Zenji V2 front end: demo wallet, live engine preview, devnet reads, attestation calls.
import { RB, RB_HASH, DAY, Engine, KIND, sha256, canon, replay, hexToBytes, tierOf } from './engine.js';
const W3 = window.solanaWeb3;
const $ = (id) => document.getElementById(id);
const usd = (c) => (c < 0 ? '−' : '') + '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd0 = (c) => (c < 0 ? '−' : '') + '$' + Math.round(Math.abs(c) / 100).toLocaleString('en-US');
const mic = (m) => usd0(m / 10000); // micro-USDC → display
const micx = (m) => usd(m / 10000);
const ts = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 16);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (a) => a ? a.slice(0, 4) + '…' + a.slice(-4) : '';
const ex = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
const txl = (sig, label) => sig ? `<a href="${ex('tx', sig)}" target="_blank" rel="noopener">${esc(label || short(sig))}</a>` : '';
const addrl = (a, label) => `<a href="${ex('address', a)}" target="_blank" rel="noopener">${esc(label || short(a))}</a>`;
function toast(m, ms = 5500) { const d = document.createElement('div'); d.innerHTML = m; $('toast').appendChild(d); setTimeout(() => d.remove(), ms); }
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } } };
async function api(path, data) {
  const r = await fetch('/api/' + path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const j = await r.json().catch(() => ({ error: 'Bad response ' + r.status })); if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status); return j;
}

/* ---------- state ---------- */
let CFG, C, WALLET, S;
const PHASE = { S1: 'Stage 1', S2: 'Stage 2', AWAIT_SLOT: 'Awaiting slot', FUNDED: 'Funded', FAILED: 'Failed', CLOSED: 'Graduated' };
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const R = rng(Date.now() & 0xffffff);
function step(p, mins) { let u = 0; for (let i = 0; i < 6; i++) u += R(); u = (u - 3) / 0.7071; return Math.max(150000, Math.round(p + u * 45 * Math.sqrt(mins))); }
function save() { store.set('zenji.v2.state', { t: S.t, px: S.px, cur: S.cur, accounts: S.accounts.map((a) => ({ key: a.key, terms: a.terms, log: a.log, txs: a.txs, recs: a.recs, buyTx: a.buyTx, lots: a.lots })) }); }
function load() {
  const st = store.get('zenji.v2.state', null);
  S = { t: st?.t || Date.UTC(2026, 11, 1, 7, 0), px: st?.px || 265000, hist: [], speed: 5, cur: st?.cur || null, accounts: [], usdc: null, chain: null, msig: [false, false, false], vSel: null, picking: false, busy: false, outage: false };
  for (const a of st?.accounts || []) { const acc = Object.assign({ txs: {}, recs: {}, chainAcct: null, held: null }, a); acc.eng = replay(acc.terms, acc.log); acc.tier = tierOf(acc.terms.tier); S.accounts.push(acc); }
  let p = S.px; for (let i = 0; i < 240; i++) { p = step(p, 5); S.hist.push(p); } S.px = S.hist[S.hist.length - 1];
}
const cur = () => S.accounts.find((a) => a.key === S.cur);

/* ---------- chain reads ---------- */
const ATA_PROGRAM = new W3.PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const TOKEN_PROGRAM = new W3.PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ataOf = (owner) => W3.PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), new W3.PublicKey(CFG.mint).toBuffer()], ATA_PROGRAM)[0];
const STATUS = ['NONE', 'S1', 'S2', 'AWAIT_SLOT', 'FUNDED', 'SETTLING', 'FAILED', 'CLOSED'];
const pkAt = (b, o) => new W3.PublicKey(b.slice(o, o + 32)).toBase58();
function decCfg(b) { const v = new DataView(b.buffer, b.byteOffset, b.byteLength), u64 = (o) => Number(v.getBigUint64(o, true)), u32 = (o) => v.getUint32(o, true);
  return { paused: b[1] === 1, committed: u64(292), owed: u64(300), paidTotal: u64(308), purchases: u32(316), passes: u32(320), fails: u32(324), payouts: u32(328),
    tierPaused: [0, 1, 2, 3, 4, 5].map((i) => b[332 + i] === 1), qHead: [0, 1, 2, 3, 4, 5].map((i) => u32(338 + i * 4)), qTail: [0, 1, 2, 3, 4, 5].map((i) => u32(362 + i * 4)) }; }
function decAcct(b) { const v = new DataView(b.buffer, b.byteOffset, b.byteLength), u64 = (o) => Number(v.getBigUint64(o, true)), u32 = (o) => v.getUint32(o, true);
  return { status: STATUS[b[0]], tier: b[1], paidCycles: b[3], trader: pkAt(b, 4), terms: Array.from(b.slice(68, 100), (x) => x.toString(16).padStart(2, '0')).join(''), lastSeq: u32(132), commitment: u64(136), carry: u64(144), paid: u64(152), ticket: u32(160), cycleNo: u32(172) }; }
async function refreshWallet() {
  try { const r = await C.getTokenAccountBalance(ataOf(WALLET.publicKey)); S.usdc = Number(r.value.amount); } catch { S.usdc = 0; }
  $('wbal').textContent = S.usdc == null ? '—' : micx(S.usdc);
}
async function refreshAcct(a) {
  const info = await C.getAccountInfo(new W3.PublicKey(a.terms.id)).catch(() => null);
  a.chainAcct = info ? decAcct(info.data) : null;
  if (a.chainAcct && a.chainAcct.terms !== a.terms.hash) a.chainAcct.stale = true; // account was repurchased later
}

/* ---------- attestation ---------- */
async function attest(a) {
  if (a.busy) { a.again = true; return; }
  a.busy = true; a.held = null; render();
  try {
    const r = await api('attest', { terms: a.terms, log: a.log });
    for (const rec of r.records) a.recs[rec.d.seq] = { msg: rec.msg, sig: rec.sig };
    for (const s of r.submitted) { a.txs[s.seq] = s.tx; toast(`On-chain: <b>${esc(s.kind)}</b> ${txl(s.tx, 'view tx')}`); }
    a.held = r.held; a.chainAcct = r.onchain;
    if (r.held) toast('Not settled yet: ' + esc(r.held), 8000);
    if (r.submitted.some((s) => s.kind === 'PAYOUT' || s.kind === 'SETTLEMENT')) refreshWallet();
    await syncSlot(a);
  } catch (e) { a.held = e.message; toast('Attestation error: ' + esc(e.message), 8000); }
  a.busy = false; save(); render();
  if (a.again) { a.again = false; attest(a); }
}
async function syncSlot(a) {
  if (a.eng.ph !== 'AWAIT_SLOT') return;
  if (!a.chainAcct || a.chainAcct.status === 'AWAIT_SLOT') { await api('crank', {}).catch(() => { }); await refreshAcct(a); }
  if (a.chainAcct?.status === 'FUNDED') { feed(a, { t: S.t, k: 'slot' }); toast(`${short(a.terms.id)}: the program opened your funded slot`); save(); }
}
function feed(a, ev) {
  a.log.push(ev); const ds = a.eng.push(ev);
  if (ds.some((d) => KIND[d.kind])) attest(a);
  return ds;
}

/* ---------- buy ---------- */
function buy(tierId) {
  const T = tierOf(tierId); const f = RB.feeSplit;
  if (S.usdc != null && S.usdc < T.fee * 10000) return toast('Not enough test USDC — press “+500 test USDC”.');
  $('mbox').innerHTML = `<h2>Buy the ${T.name} challenge</h2>
  <ul class="steps">
   <li><span class="s">1</span><span>Demo wallet ${addrl(WALLET.publicKey.toBase58())} signs the purchase in your browser; the sponsor pays network fees.</span></li>
   <li><span class="s">2</span><span>KYC stand-in: the program stores only a salted identity hash, one active account per identity per tier.</span></li>
   <li><span class="s">3</span><span>Terms (rulebook v1, tier, start time) are hashed and written into your on-chain account.</span></li>
   <li><span class="s">4</span><span>The program splits ${usd(T.fee)} in the same transaction: vault ${usd(bps(T.fee, f.vault))} · ops ${usd(bps(T.fee, f.ops))} · emergency ${usd(bps(T.fee, f.emergency))} · tax/legal ${usd(T.fee - bps(T.fee, f.vault) - bps(T.fee, f.ops) - bps(T.fee, f.emergency))}.</span></li>
  </ul>
  <p class="small mute">Stage 1 +8% · Stage 2 +5% · daily loss 5% · max loss 10% static · min 3 trading days per stage. Funded cap ${usd0(T.cap)} per 14-day cycle, 6 cycles.</p>
  <div class="row-btns"><button class="pri" id="mPay">Sign &amp; pay ${usd(T.fee)} test USDC</button><button class="ghost" id="mCancel">Cancel</button></div><p class="small" id="mOut"></p>`;
  $('modal').classList.add('on');
  $('mCancel').onclick = () => $('modal').classList.remove('on');
  $('mPay').onclick = async () => {
    $('mPay').disabled = true; $('mOut').textContent = 'Building transaction…';
    try {
      const r = await api('buy', { wallet: WALLET.publicKey.toBase58(), tier: tierId, t0: S.t });
      const tx = W3.Transaction.from(Uint8Array.from(atob(r.tx), (c) => c.charCodeAt(0)));
      tx.partialSign(WALLET);
      $('mOut').textContent = 'Signed in your browser · sending to devnet…';
      const s = await api('submit', { tx: btoa(String.fromCharCode(...tx.serialize())) });
      const key = r.acct + '@' + r.terms.t0;
      const a = { key, terms: r.terms, log: [], txs: {}, recs: {}, buyTx: s.sig, lots: Math.max(1, Math.round(T.size / 2500000 * 100)), tier: T, chainAcct: null };
      a.eng = new Engine(a.terms); S.accounts.push(a); S.cur = key; S.picking = false;
      $('lots').value = (a.lots / 100).toFixed(2);
      feed(a, { t: S.t, k: 'px', p: S.px }); save();
      $('modal').classList.remove('on'); toast(`Challenge bought on-chain ${txl(s.sig, 'view tx')}`);
      refreshWallet(); refreshAcct(a).then(render);
    } catch (e) { $('mOut').innerHTML = '<span class="bad">' + esc(e.message) + '</span>'; $('mPay').disabled = false; }
  };
}
const bps = (x, b) => Math.floor(x * b / 10000);

/* ---------- trading + clock ---------- */
function order(side) { const a = cur(); if (!a || !a.eng.trading()) return; const lots = Math.round(parseFloat($('lots').value) * 100); if (!(lots >= 1)) return toast('Enter lots ≥ 0.01'); feed(a, { t: S.t, k: 'open', id: 'P' + Date.now().toString(36), side, lots, p: S.px }); save(); render(); }
function closePos(id) { const a = cur(); if (a) { feed(a, { t: S.t, k: 'close', id, p: S.px }); save(); render(); } }
function closeAll() { const a = cur(); if (!a) return; for (const id of Object.keys(a.eng.pos)) feed(a, { t: S.t, k: 'close', id, p: S.px }); save(); render(); }
function advance(mins, jump) {
  S.t += mins * 60000; S.px = jump ? Math.max(150000, S.px + jump) : step(S.px, mins); S.hist.push(S.px); if (S.hist.length > 400) S.hist.shift();
  for (const a of S.accounts) { const e = a.eng; if (e.ph === 'CLOSED' || (e.ph === 'FAILED' && !e.settle)) continue;
    if (Object.keys(e.pos).length) feed(a, { t: S.t, k: 'px', p: S.px });
    else if (Math.floor(S.t / DAY) > e.day || ((e.ph === 'FUNDED' || e.settle) && S.t >= e.next)) feed(a, { t: S.t, k: 'clk' }); }
}
let last = 0, lastSave = 0;
function loop(now) { if (S.speed && now - last > 320) { last = now; advance(S.speed); render(); if (now - lastSave > 3000) { lastSave = now; save(); } } requestAnimationFrame(loop); }
function skipTo(target) { let g = 0; while (S.t < target && g++ < 6000) advance(Math.max(1, Math.min(60, Math.ceil((target - S.t) / 60000)))); save(); render(); }

/* ---------- render ---------- */
function ruleText(d) { const v = d.v; switch (d.kind) {
  case 'FAIL': return `${d.rule}: equity ${usd(v.equity)} < floor ${usd(v.floor)}`;
  case 'STAGE1_PASS': case 'STAGE2_PASS': return `Balance ${usd(v.balance)} ≥ target ${usd(v.target)} · ${v.tradingDays} trading days`;
  case 'FUNDED_OPEN': return `Commitment ${usd0(v.commitment)} · first cycle ${ts(v.firstCycle)}`;
  case 'PAYOUT': return `Profit ${usd(v.profit)} → 80% ${usd(v.share)} + carry ${usd(v.carryIn)} · cap ${usd0(v.cap)} · paid ${usd(v.payable)} · carry ${usd(v.carryOut)} · ${v.paidCycles}/6`;
  case 'PAYOUT_SKIPPED': return `Skipped: ${v.reason}${v.reason === 'P4-CONSISTENCY' ? ` (best day ${usd(v.maxDayPnl)} > 40% of ${usd(v.profit)})` : ''}${v.reason === 'P6-FIRST-PAYOUT-DAYS' ? ` (${v.fundedDays}/5 funded trading days)` : ''}`;
  case 'SETTLEMENT': return `Carry ${usd(v.carryIn)} → paid ${usd(v.payable)}, forfeited ${usd(v.forfeited)}`;
  case 'GRADUATED': return '6 paid cycles · free next-tier evaluation';
  case 'SNAPSHOT': return `${v.day} close · balance ${usd(v.balance)} · equity ${usd(v.equity)}`;
  default: return ''; } }
function proof(a, d) {
  if (a.txs[d.seq]) return `<span class="ok">on-chain</span> ${txl(a.txs[d.seq], 'tx')} · <a href="#verify" data-vsel="${esc(a.key)}|${d.seq}">verify</a>`;
  if (!KIND[d.kind]) return a.recs[d.seq] ? `signed · <a href="#verify" data-vsel="${esc(a.key)}|${d.seq}">verify</a>` : 'off-chain';
  return a.busy ? 'submitting…' : (a.held ? `<span class="bad">pending</span> <button data-retry="${esc(a.key)}" style="min-height:28px;padding:2px 8px">retry</button>` : 'queued');
}
function render() {
  $('clk').textContent = ts(S.t);
  const a = cur(); $('skipCycle').disabled = !(a && (a.eng.ph === 'FUNDED' || a.eng.settle));
  const view = (location.hash || '#trade').slice(1);
  if (view === 'trade') renderTrade(); else if (view === 'verify') renderVerifyList();
}
function renderTrade() {
  const has = S.accounts.length > 0, a = cur();
  $('noAcct').style.display = has ? 'none' : 'block';
  $('acctStrip').innerHTML = S.accounts.map((x) => `<button class="chip ${x.key === S.cur ? 'on' : ''}" data-acct="${esc(x.key)}">${esc(x.tier.name)} · ${short(x.terms.id)} <span class="badge b-${x.eng.ph}">${PHASE[x.eng.ph]}</span></button>`).join('') + (has ? '<button class="chip" id="newCh">+ New challenge</button>' : '');
  const showPicker = !has || S.picking || !a;
  $('tierPicker').style.display = showPicker ? 'grid' : 'none'; $('acctView').style.display = !showPicker ? 'block' : 'none';
  if (showPicker) { const cp = S.chain?.cfg; $('tierPicker').innerHTML = RB.tiers.map((T, i) => { const paused = cp?.tierPaused[i]; return `<div class="card tier"><div class="mute small">Account size</div><div class="size">${T.name}</div><dl>
    <dt>Fee</dt><dd>${usd0(T.fee)}</dd><dt>Cap per 14-day cycle</dt><dd>${usd0(T.cap)}</dd><dt>Max lifetime payout</dt><dd>${usd0(T.cap * 6)}</dd><dt>Funded in pilot</dt><dd>${T.funded ? 'Yes' : 'After gate'}</dd></dl>
    <button class="${T.funded ? 'pri' : ''}" data-buy="${T.id}" ${paused || !T.funded ? 'disabled' : ''}>${paused ? 'Sales paused (queue)' : T.funded ? 'Buy challenge' : 'Opens after pilot gate'}</button></div>`; }).join(''); return; }
  const e = a.eng;
  $('acctTitle').textContent = `${a.tier.name} · ${PHASE[e.ph]}`; $('acctTerms').innerHTML = 'account ' + addrl(a.terms.id) + ' · terms ' + a.terms.hash.slice(0, 12) + '…';
  const fl = e.eq - e.bal; $('nEq').textContent = usd(e.eq); $('nBal').textContent = usd(e.bal); $('nFl').textContent = usd(fl); $('nFl').className = 'v ' + (fl > 0 ? 'up' : fl < 0 ? 'dn' : '');
  $('lotHint').textContent = `$1 move = ${usd((parseFloat($('lots').value) || 0) * 100 * 100)}`;
  ['bBuy', 'bSell', 'bCloseAll'].forEach((id) => $(id).disabled = !e.trading());
  const f = e.floors(), tb = e.ph === 'S1' ? RB.s1Bps : RB.s2Bps, target = e.start + bps(e.start, tb);
  const dUsed = Math.max(0, e.dayRef - e.eq), dLim = bps(e.dayRef, RB.dailyBps), mUsed = Math.max(0, e.start - e.eq), mLim = bps(e.start, RB.maxBps);
  const g = (lab, val, pct, cls) => `<div class="gauge"><div class="row"><span>${lab}</span><b>${val}</b></div><div class="track ${cls}"><span style="width:${Math.min(100, Math.max(0, pct))}%"></span></div></div>`;
  let gh = g('Daily loss used (5% of day start)', `${usd(dUsed)} of ${usd(dLim)}`, dUsed / dLim * 100, 'loss') + g('Max loss used (10% static)', `${usd(mUsed)} of ${usd(mLim)}`, mUsed / mLim * 100, 'loss');
  if (e.ph === 'S1' || e.ph === 'S2') gh += g(`Profit target (${tb / 100}%)`, `${usd(Math.max(0, e.bal - e.start))} of ${usd(target - e.start)}`, (e.bal - e.start) / (target - e.start) * 100, 'gain') + g('Trading days', `${e.days.size} of ${RB.minDays}`, e.days.size / RB.minDays * 100, 'gain');
  if (e.ph === 'FUNDED') { const pr = e.bal - e.start; gh += g('Funded trading days (first payout)', `${e.fDays.size} of ${RB.firstPayoutDays}`, e.fDays.size / RB.firstPayoutDays * 100, 'gain') + g('Paid cycles (lifetime)', `${e.paid} of 6`, e.paid / 6 * 100, 'gain') + `<div class="small">Next cycle <b>${ts(e.next)}</b> · profit this cycle <b class="${pr >= 0 ? 'up' : 'dn'}">${usd(pr)}</b> · carry ${usd(e.carry)} · cap ${usd0(a.tier.cap)}</div>`; }
  gh += `<div class="small mute">Day-start reference ${usd(e.dayRef)} · daily floor ${usd(f.daily)} · max floor ${usd(f.max)}</div>`;
  $('gauges').innerHTML = gh;
  const ch = a.chainAcct;
  $('chainBox').innerHTML = ch ? `<table><tbody>
    <tr><td>Status (program)</td><td class="r"><b>${esc(ch.status)}</b></td></tr><tr><td>Last attested decision</td><td class="r">${ch.lastSeq ? '#' + (ch.lastSeq - 1) : 'none yet'}</td></tr>
    <tr><td>Vault commitment</td><td class="r">${micx(ch.commitment)}</td></tr><tr><td>Carry owed</td><td class="r">${micx(ch.carry)}</td></tr>
    <tr><td>Paid to you</td><td class="r">${micx(ch.paid)} · ${ch.paidCycles}/6</td></tr></tbody></table>
    <div style="margin-top:6px">${a.buyTx ? 'Purchase ' + txl(a.buyTx, 'tx') + ' · ' : ''}${addrl(a.terms.id, 'account on Explorer')}</div>${a.busy ? '<div class="mute">Submitting signed decisions…</div>' : ''}${a.held ? `<div class="bad">${esc(a.held)}</div>` : ''}` : '<span class="mute">Reading account…</span>';
  let msg = '';
  if (e.ph === 'S1' || e.ph === 'S2') { const met = e.bal >= target; msg = `<b>${PHASE[e.ph]}:</b> reach ${usd(target)} closed balance with at least ${RB.minDays} trading days. ${met && e.days.size < RB.minDays ? `Target met — trade on ${RB.minDays - e.days.size} more day(s).` : ''}${met && Object.keys(e.pos).length ? 'Target met — close positions to pass.' : ''}`; }
  if (e.ph === 'AWAIT_SLOT') msg = `<b>Stage 2 passed.</b> ${ch?.status === 'AWAIT_SLOT' ? `The program queued you (ticket ${ch.ticket}): the vault needs ${usd0(2 * a.tier.cap)} free for ${a.tier.name}. Simulate purchases on the Vault page, then run the queue crank.` : 'Asking the program for a funded slot…'} <button data-sync="${esc(a.key)}">Check slot</button>`;
  if (e.ph === 'FUNDED') msg = `<b>Funded.</b> 80% of profit is yours, paid by the program from the vault every 14 days up to ${usd0(a.tier.cap)}. Use “Skip to payout cycle date” to trigger a payout transaction.`;
  if (e.ph === 'FAILED') { const d = [...e.out].reverse().find((x) => x.kind === 'FAIL'); msg = `<b class="bad">Failed by ${d ? esc(d.rule) : ''}</b> at ${d ? ts(d.t) : ''} — ${d ? esc(ruleText(d)) : ''}. ${e.settle ? 'Earned carry settles at the next cycle date. ' : ''}<button data-buy="${a.tier.id}" style="margin-left:8px">Repurchase now</button>`; }
  if (e.ph === 'CLOSED') msg = '<b>Graduated.</b> Six paid cycles complete.';
  $('stageMsg').innerHTML = msg ? `<div class="stage-msg">${msg}</div>` : '';
  $('posT').innerHTML = Object.entries(e.pos).map(([id, p]) => { const pl = p.side * (S.px - p.entry) * p.lots; return `<tr><td class="${p.side > 0 ? 'up' : 'dn'}">${p.side > 0 ? 'Buy' : 'Sell'}</td><td class="r">${(p.lots / 100).toFixed(2)}</td><td class="r">${(p.entry / 100).toFixed(2)}</td><td class="r ${pl >= 0 ? 'up' : 'dn'}">${usd(pl)}</td><td class="r"><button data-close="${id}" style="min-height:32px;padding:4px 10px">Close</button></td></tr>`; }).join('') || '<tr><td colspan="5" class="mute">No open positions</td></tr>';
  const pays = e.out.filter((d) => ['PAYOUT', 'PAYOUT_SKIPPED', 'SETTLEMENT'].includes(d.kind));
  $('payMeta').textContent = e.ph === 'FUNDED' ? `· ${e.paid}/6 paid` : '';
  $('payT').innerHTML = pays.map((d) => `<tr><td>${d.kind === 'SETTLEMENT' ? 'Close' : '#' + d.v.cycle}${d.kind === 'PAYOUT_SKIPPED' ? ` <span class="small bad">${esc(d.v.reason)}</span>` : ''}</td><td class="r">${usd(d.v.profit || 0)}</td><td class="r">${usd(d.v.share || 0)}</td><td class="r up">${usd(d.v.payable)}</td><td class="r">${usd(d.v.carryOut || 0)}</td><td>${txl(a.txs[d.seq], 'tx') || '—'}</td></tr>`).join('') || '<tr><td colspan="6" class="mute">Payouts appear here once funded</td></tr>';
  const snap = $('showSnap').checked;
  $('decT').innerHTML = [...e.out].reverse().filter((d) => snap || d.kind !== 'SNAPSHOT').map((d) => `<tr><td style="white-space:nowrap">${ts(d.t)}</td><td><b>${d.kind}</b></td><td>${esc(d.rule)}</td><td class="small">${esc(ruleText(d))}</td><td class="small">${proof(a, d)}</td></tr>`).join('') || '<tr><td colspan="5" class="mute">Decisions appear as the engine makes them</td></tr>';
  drawChart(a);
}
function drawChart(a) {
  const c = $('chart'), Wd = c.clientWidth, H = c.clientHeight; if (!Wd) return; const dpr = devicePixelRatio || 1; c.width = Wd * dpr; c.height = H * dpr;
  const x = c.getContext('2d'); x.scale(dpr, dpr); const cs = getComputedStyle(document.body), col = (n) => cs.getPropertyValue(n).trim();
  const h = S.hist, pos = Object.values(a.eng.pos); let lo = Math.min(...h, ...pos.map((p) => p.entry)), hi = Math.max(...h, ...pos.map((p) => p.entry)); const pad = (hi - lo) * .08 + 50; lo -= pad; hi += pad;
  const Rm = 64, X = (i) => i / (h.length - 1) * (Wd - Rm), Y = (p) => 8 + (hi - p) / (hi - lo) * (H - 30);
  x.font = '12px Geist,system-ui'; x.fillStyle = col('--mute'); x.strokeStyle = col('--line'); x.lineWidth = 1;
  for (let k = 0; k <= 4; k++) { const p = lo + (hi - lo) * k / 4, y = Y(p); x.beginPath(); x.moveTo(0, y); x.lineTo(Wd - Rm, y); x.stroke(); x.fillText((p / 100).toFixed(2), Wd - Rm + 6, y + 4); }
  x.fillText('XAU/USD (simulated) · last ' + h.length + ' ticks', 6, H - 6);
  for (const p of pos) { const y = Y(p.entry); x.strokeStyle = p.side > 0 ? col('--up') : col('--dn'); x.setLineDash([5, 4]); x.beginPath(); x.moveTo(0, y); x.lineTo(Wd - Rm, y); x.stroke(); x.setLineDash([]); x.fillStyle = x.strokeStyle; x.fillText(`${p.side > 0 ? 'Buy' : 'Sell'} ${(p.lots / 100).toFixed(2)} @ ${(p.entry / 100).toFixed(2)}`, 8, y - 5); }
  x.strokeStyle = col('--ink'); x.lineWidth = 1.6; x.beginPath(); h.forEach((p, i) => i ? x.lineTo(X(i), Y(p)) : x.moveTo(X(i), Y(p))); x.stroke();
  const y = Y(S.px); x.fillStyle = col('--acc'); x.beginPath(); x.arc(Wd - Rm, y, 4, 0, 7); x.fill(); x.fillRect(Wd - Rm + 4, y - 10, Rm - 4, 20); x.fillStyle = '#fff'; x.fillText((S.px / 100).toFixed(2), Wd - Rm + 8, y + 4);
}

/* ---------- vault (all from chain) ---------- */
async function loadVault() {
  $('vSub').textContent = 'Reading devnet…';
  try {
    const pid = new W3.PublicKey(CFG.programId);
    const [cfgI, vb, ob, eb, tb, accts, sigs] = await Promise.all([
      C.getAccountInfo(new W3.PublicKey(CFG.config)), C.getTokenAccountBalance(new W3.PublicKey(CFG.vault)),
      C.getTokenAccountBalance(new W3.PublicKey(CFG.feeWallets.ops)), C.getTokenAccountBalance(new W3.PublicKey(CFG.feeWallets.emergency)), C.getTokenAccountBalance(new W3.PublicKey(CFG.feeWallets.tax)),
      C.getProgramAccounts(pid, { filters: [{ dataSize: 192 }] }), C.getSignaturesForAddress(new W3.PublicKey(CFG.config), { limit: 30 })]);
    const cfg = decCfg(cfgI.data), vault = Number(vb.value.amount);
    S.chain = { cfg, vault, fee: { ops: +ob.value.amount, em: +eb.value.amount, tax: +tb.value.amount }, accts: accts.map((x) => ({ key: x.pubkey.toBase58(), ...decAcct(x.account.data) })) };
    renderVault();
    const txs = await C.getTransactions(sigs.map((s) => s.signature), { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
    const rows = [];
    txs.forEach((t, i) => { const logs = (t?.meta?.logMessages || []).filter((l) => l.includes('ZENJI|')).map((l) => l.replace('Program log: ', '')); const err = t?.meta?.err;
      if (!logs.length) rows.push({ t: sigs[i].blockTime, ev: err ? 'REJECTED' : 'TX', det: err ? 'Transaction rejected by the program' : '', sig: sigs[i].signature, err });
      for (const l of logs) { const p = l.split('|'); rows.push({ t: sigs[i].blockTime, ev: p[1], det: p.slice(2).map((x) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x) ? short(x) : x.replace(/^(fee|vault|ops|emergency|tax|amount|carry|commit|need|free|free_before)=(\d+)$/, (m, k, n) => k + ' ' + micx(+n))).join(' · '), sig: sigs[i].signature }); } });
    $('ledT').innerHTML = rows.map((r) => `<tr><td style="white-space:nowrap">${r.t ? ts(r.t * 1000) : ''}</td><td><b class="${r.err ? 'bad' : ''}">${esc(r.ev)}</b></td><td class="small">${esc(r.det)}</td><td>${txl(r.sig)}</td></tr>`).join('') || '<tr><td colspan="4" class="mute">No transactions yet</td></tr>';
    $('vSub').innerHTML = `Live from devnet · program ${addrl(CFG.programId)} · vault ${addrl(CFG.vault)} · refreshed ${new Date().toLocaleTimeString()}`;
  } catch (e) { $('vSub').innerHTML = '<span class="bad">Could not read devnet: ' + esc(e.message) + '</span> <button id="vRetry">Retry</button>'; }
}
function renderVault() {
  const { cfg, vault, fee, accts } = S.chain, free = Math.max(0, vault - cfg.committed - cfg.owed), cov = cfg.committed + cfg.owed ? vault / (cfg.committed + cfg.owed) : Infinity;
  $('vTitle').textContent = `The vault holds ${mic(vault)} test USDC and covers every funded account it has opened.`;
  const k = [['Vault balance', mic(vault), 'program-owned token account'], ['Committed to funded slots', mic(cfg.committed), accts.filter((a) => a.commitment > 0).length + ' accounts'], ['Earned, not yet paid', mic(cfg.owed), 'carry owed to traders'],
    ['Coverage ratio', isFinite(cov) ? cov.toFixed(2) + '×' : '—', 'balance ÷ (committed + owed)'], ['Free capacity', mic(free), 'gates new funded slots'], ['Purchases', cfg.purchases.toLocaleString(), 'recorded on-chain'],
    ['Stage 2 passes', cfg.passes.toLocaleString(), cfg.fails + ' fails recorded'], ['Payouts paid', mic(cfg.paidTotal), cfg.payouts + ' payout transactions']];
  $('kpis').innerHTML = k.map(([l, v, s]) => `<div class="card kpi"><div class="small mute">${l}</div><div class="v">${v}</div><div class="small mute">${s}</div></div>`).join('');
  const parts = [['Committed', cfg.committed, '#2d6cdf'], ['Owed (carry)', cfg.owed, '#ff4f00'], ['Free capacity', free, '#0b7d55']], tot = Math.max(1, vault);
  $('vbar').innerHTML = parts.map(([l, v, c]) => `<div style="width:${v / tot * 100}%;background:${c}" title="${l}">${v / tot > .12 ? mic(v) : ''}</div>`).join('');
  $('vleg').innerHTML = parts.map(([l, v, c]) => `<span><i style="background:${c}"></i>${l} ${mic(v)}</span>`).join('');
  $('gateT').innerHTML = RB.tiers.map((T, i) => { const need = 2 * T.cap * 10000, q = cfg.qTail[i] - cfg.qHead[i]; return `<tr><td>${T.name}</td><td class="r">${usd0(T.cap)}</td><td class="r">${usd0(T.cap * 2)}</td><td class="r">${T.funded ? Math.floor(free / need) : '—'}</td><td class="r">${q}</td><td>${!T.funded ? '<span class="mute">Closed in pilot</span>' : cfg.tierPaused[i] ? '<span class="bad">Paused</span>' : '<span class="ok">Open</span>'}</td></tr>`; }).join('');
  $('msig').innerHTML = ['Signer A', 'Signer B', 'Signer C'].map((n, i) => `<label class="chip"><input type="checkbox" data-sig="${i}" ${S.msig[i] ? 'checked' : ''}> ${n} ${addrl(CFG.signers[i])}</label>`).join('');
  $('pauseState').innerHTML = cfg.paused ? '<span class="bad">Vault paused (on-chain)</span>' : '<span class="ok">Vault live</span>';
  $('splitT').innerHTML = [['Payout vault (45%)', mic(vault), CFG.vault], ['Operations (40%)', mic(fee.ops), CFG.feeWallets.ops], ['Emergency (10%)', mic(fee.em), CFG.feeWallets.emergency], ['Tax & legal (5%)', mic(fee.tax), CFG.feeWallets.tax]].map((r) => `<tr><td>${r[0]} ${addrl(r[2])}</td><td class="r">${r[1]}</td></tr>`).join('');
  const mine = new Set(S.accounts.map((a) => a.terms.id));
  $('acctT').innerHTML = accts.sort((x, y) => (mine.has(y.key) - mine.has(x.key)) || (y.paid - x.paid)).slice(0, 150).map((x) => `<tr><td>${addrl(x.key)}${mine.has(x.key) ? ' <b class="small">yours</b>' : ''}</td><td>${tierOf(x.tier)?.name || x.tier}</td><td>${esc(x.status)}</td><td class="r">${micx(x.paid)}</td><td class="r">${micx(x.carry)}</td><td class="r">${micx(x.commitment)}</td><td class="r">${x.paidCycles}/6</td></tr>`).join('');
}
async function action(btn, fn) { btn.disabled = true; try { await fn(); } catch (e) { $('actOut').innerHTML = '<span class="bad">' + esc(e.message) + '</span>'; } btn.disabled = false; loadVault(); }

/* ---------- verify ---------- */
function renderVerifyList() {
  const all = []; for (const a of S.accounts) for (const d of a.eng.out) if (d.kind !== 'SNAPSHOT') all.push([a, d]); all.reverse();
  $('vList').innerHTML = all.map(([a, d]) => `<tr class="sel ${S.vSel === a.key + '|' + d.seq ? 'on' : ''}" data-vsel="${esc(a.key)}|${d.seq}"><td>${short(a.terms.id)}</td><td>${d.seq}</td><td><b>${d.kind}</b>${a.txs[d.seq] ? ' <span class="ok small">chain</span>' : ''}</td><td style="white-space:nowrap">${ts(d.t)}</td></tr>`).join('') || '<tr><td colspan="4" class="mute">No decisions yet</td></tr>';
}
function showVerify(key) {
  S.vSel = key; const i = key.lastIndexOf('|'), ak = key.slice(0, i), seq = +key.slice(i + 1), a = S.accounts.find((x) => x.key === ak); if (!a) return;
  const d = a.eng.out[seq], rec = a.recs[seq];
  $('vPane').innerHTML = `<h3>${short(a.terms.id)} · decision #${d.seq} · ${d.kind}</h3><pre>${esc(JSON.stringify(d, null, 2))}</pre>
   <p class="hash">Signed message ${rec ? esc(rec.msg) : '(not signed yet — trade on or press retry)'}<br>Signature ${rec ? esc(rec.sig) : '—'}<br>Engine key ${addrl(CFG.engine, CFG.engine)}</p>
   <div class="row-btns"><button class="pri" id="vSig" ${rec ? '' : 'disabled'}>1 · Verify signature</button><button id="vRep">2 · Replay raw log</button><button id="vTam">3 · Tamper one tick</button><button id="vChain" ${a.txs[seq] ? '' : 'disabled'}>4 · Check on Solana</button></div><div id="vOut" style="margin-top:10px"></div>`;
  const out = (m) => { $('vOut').innerHTML += `<p class="small">${m}</p>`; };
  const recHash = (dd) => sha256(canon(dd));
  $('vSig').onclick = async () => {
    try { const key = await crypto.subtle.importKey('raw', new W3.PublicKey(CFG.engine).toBytes(), { name: 'Ed25519' }, false, ['verify']);
      const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, hexToBytes(rec.sig), hexToBytes(rec.msg));
      const inside = rec.msg.slice(202) === recHash(d);
      out(ok && inside ? '<span class="ok">✓ Valid engine signature</span>, and the signed message contains this record\'s SHA-256 (' + recHash(d).slice(0, 16) + '…).' : '<span class="bad">✗ Signature or record hash mismatch</span>');
    } catch (e) { out('This browser cannot verify Ed25519 locally (' + esc(e.message) + '). The Solana program verified it on-chain — see step 4.'); }
  };
  $('vRep').onclick = () => { const t0 = performance.now(), r = replay(a.terms, a.log).out[seq]; out(r && recHash(r) === recHash(d) ? `<span class="ok">✓ Replay matches</span> — ${a.log.length} raw events re-run in ${(performance.now() - t0).toFixed(0)} ms; identical record hash.` : '<span class="bad">✗ Replay differs</span>'); };
  $('vTam').onclick = () => { const log = a.log.map((e) => Object.assign({}, e)), idx = log.findIndex((e) => e.k === 'px' || e.k === 'open'); if (idx < 0) return out('Nothing to tamper with yet.'); log[idx].p += 100;
    const r = replay(a.terms, log).out[seq]; out(r && recHash(r) === recHash(d) ? 'Unchanged.' : `<span class="bad">✗ Mismatch</span> — moving event #${idx} by $1.00 gives record hash ${r ? recHash(r).slice(0, 12) : '—'}… instead of the signed ${recHash(d).slice(0, 12)}…. A dispute checker would reject the altered log.`); };
  $('vChain').onclick = async () => { const sig = a.txs[seq]; const t = await C.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
    const logs = (t?.meta?.logMessages || []).join('\n'); const keys = (t?.transaction?.message?.staticAccountKeys || t?.transaction?.message?.accountKeys || []).map((k) => k.toBase58 ? k.toBase58() : String(k)); const okk = t && !t.meta.err && logs.includes('ZENJI|' + d.kind) && keys.includes('Ed25519SigVerify111111111111111111111111111');
    out(okk ? `<span class="ok">✓ On Solana:</span> slot ${t.slot}, the Ed25519 precompile verified the engine signature and the program accepted ${esc(d.kind)}. ${txl(sig, 'Open in Explorer')}` : '<span class="bad">✗ Could not confirm on-chain</span> ' + txl(sig)); };
}

/* ---------- rules ---------- */
function renderRules() {
  $('rbHash').textContent = 'Rulebook hash ' + RB_HASH + ' — every account stores it inside its on-chain terms hash.';
  $('rbTiers').innerHTML = RB.tiers.map((T) => `<tr><td>${T.name}</td><td class="r">${usd0(T.fee)}</td><td class="r">${usd0(T.cap)}</td><td class="r">${usd0(T.cap * 6)}</td><td>${T.funded ? 'Yes' : 'After gate'}</td></tr>`).join('');
  $('addrT').innerHTML = [['Zenji program', CFG.programId], ['Config (state)', CFG.config], ['Vault authority (PDA)', CFG.vaultAuthority], ['Vault token account', CFG.vault], ['Test USDC mint', CFG.mint], ['Engine signing key', CFG.engine], ['Fee sponsor', CFG.sponsor], ['Your demo wallet', WALLET.publicKey.toBase58()]].map(([l, a]) => `<tr><td>${l}</td><td>${addrl(a, a)}</td></tr>`).join('');
}

/* ---------- events ---------- */
function route() { const v = (location.hash || '#trade').slice(1), ok = ['trade', 'vault', 'verify', 'rules'].includes(v) ? v : 'trade';
  document.querySelectorAll('.view').forEach((s) => s.classList.toggle('on', s.id === 'v-' + ok)); document.querySelectorAll('#nav a').forEach((n) => n.classList.toggle('on', n.dataset.v === ok));
  if (ok === 'rules') renderRules(); if (ok === 'vault') loadVault(); render(); }
addEventListener('hashchange', route);
document.addEventListener('click', (ev) => {
  const t = ev.target.closest('button,a,tr'); if (!t) return;
  if (t.dataset.buy) { S.picking = false; buy(+t.dataset.buy); }
  else if (t.dataset.acct) { S.cur = t.dataset.acct; S.picking = false; const a = cur(); $('lots').value = (a.lots / 100).toFixed(2); refreshAcct(a).then(render); render(); }
  else if (t.id === 'newCh') { S.picking = true; render(); }
  else if (t.dataset.close) closePos(t.dataset.close);
  else if (t.dataset.jump) { advance(1, +t.dataset.jump); save(); render(); }
  else if (t.dataset.retry) { const a = S.accounts.find((x) => x.key === t.dataset.retry); if (a) attest(a); }
  else if (t.dataset.sync) { const a = S.accounts.find((x) => x.key === t.dataset.sync); if (a) syncSlot(a).then(render); }
  else if (t.dataset.vsel) { if (t.tagName === 'A') { ev.preventDefault(); location.hash = '#verify'; } showVerify(t.dataset.vsel); renderVerifyList(); }
  else if (t.dataset.s !== undefined) { S.speed = +t.dataset.s; document.querySelectorAll('#speed button').forEach((b) => b.classList.toggle('on', b === t)); }
  else if (t.id === 'vRetry') loadVault();
});
document.addEventListener('change', (ev) => { if (ev.target.dataset.sig !== undefined) S.msig[+ev.target.dataset.sig] = ev.target.checked; if (ev.target.id === 'showSnap' || ev.target.id === 'lots') render(); });
$('bBuy').onclick = () => order(1); $('bSell').onclick = () => order(-1); $('bCloseAll').onclick = closeAll;
$('faucet').onclick = async () => { $('faucet').disabled = true; try { const r = await api('faucet', { wallet: WALLET.publicKey.toBase58() }); toast(`+500 test USDC minted ${txl(r.sig, 'view tx')}`); await refreshWallet(); } catch (e) { toast('Faucet: ' + esc(e.message)); } $('faucet').disabled = false; };
$('skipDay').onclick = () => skipTo((Math.floor(S.t / DAY) + 1) * DAY + 7 * 3600000);
$('skipCycle').onclick = () => { const a = cur(); if (a) skipTo(a.eng.next + 5 * 60000); };
$('bgSim').onclick = () => action($('bgSim'), async () => { $('actOut').textContent = 'Sending 5 purchases from bot wallets…'; const r = await api('sim', { n: 5 }); $('actOut').innerHTML = r.results.map((x) => x.sig ? `${x.tier} bought ${txl(x.sig)}` : `<span class="bad">${esc(x.tier)}: ${esc(x.error)}</span>`).join(' · '); });
$('bgCrank').onclick = () => action($('bgCrank'), async () => { const r = await api('crank', {}); $('actOut').innerHTML = r.results.length ? r.results.map((x) => x.opened ? `Slot opened for ${short(x.acct)} ${txl(x.opened)}` : `${short(x.acct)}: ${esc(x.error)}`).join('<br>') : 'No queue head is waiting.'; for (const a of S.accounts) if (a.eng.ph === 'AWAIT_SLOT') syncSlot(a); });
$('adminWd').onclick = () => action($('adminWd'), async () => { const r = await api('withdraw', {}); $('actOut').innerHTML = r.rejected ? `<span class="ok">✓ Rejected on-chain:</span> the program has no withdrawal instruction. ${txl(r.sig, 'failed tx')}` : 'Unexpected: ' + esc(JSON.stringify(r)); });
const pauseAct = (p) => action(p ? $('bPause') : $('bUnpause'), async () => { const sel = S.msig.map((v, i) => v ? i : -1).filter((i) => i >= 0); const r = await api('pause', { pause: p, signers: sel });
  $('actOut').innerHTML = r.ok ? `<span class="ok">✓ ${p ? 'Paused' : 'Unpaused'}</span> with ${sel.length} signers ${txl(r.sig)}` : `<span class="bad">✗ ${esc(r.reason)}</span> with ${sel.length} signer(s) ${txl(r.sig, 'failed tx')}`;
  if (!p && r.ok) for (const a of S.accounts) if (a.held) attest(a); });
$('bPause').onclick = () => pauseAct(true); $('bUnpause').onclick = () => pauseAct(false);
addEventListener('resize', () => { const a = cur(); if (a && (location.hash || '#trade') === '#trade') drawChart(a); });

/* ---------- boot ---------- */
(async () => {
  load();
  try { CFG = await api('config'); } catch (e) { $('net').innerHTML = '<span class="bad">Server not ready: ' + esc(e.message) + '</span>'; return; }
  C = new W3.Connection(CFG.rpc, 'confirmed');
  let sk = store.get('zenji.v2.wallet', null);
  if (!sk) { const k = W3.Keypair.generate(); sk = Array.from(k.secretKey); store.set('zenji.v2.wallet', sk); }
  WALLET = W3.Keypair.fromSecretKey(Uint8Array.from(sk));
  $('wAddr').textContent = short(WALLET.publicKey.toBase58()); $('wAddr').href = ex('address', WALLET.publicKey.toBase58());
  $('net').innerHTML = `Devnet · program ${addrl(CFG.programId)}`;
  route(); requestAnimationFrame(loop);
  await refreshWallet();
  if (S.usdc === 0) { toast('New demo wallet — minting 500 test USDC…'); $('faucet').click(); }
  for (const a of S.accounts) refreshAcct(a).then(() => { if (a.chainAcct && !a.chainAcct.stale && a.chainAcct.lastSeq < Math.max(0, ...a.eng.out.filter((d) => KIND[d.kind]).map((d) => d.seq + 1))) attest(a); syncSlot(a); render(); });
  C.getAccountInfo(new W3.PublicKey(CFG.config)).then((i) => { if (i) { S.chain = Object.assign(S.chain || {}, { cfg: decCfg(i.data) }); render(); } });
  setInterval(() => { if ((location.hash || '') === '#vault') loadVault(); refreshWallet(); }, 20000);
})();
