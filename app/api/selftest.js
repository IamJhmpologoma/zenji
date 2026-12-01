// End-to-end self-test on the live cluster (protected by SETUP_TOKEN): a fresh bot trader buys a $2.5K
// challenge, the engine signs its passes, the program opens a funded slot, and a payout is settled.
import { Keypair, PublicKey, Transaction, Ed25519Program } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, acctPda, identityOf, feeWallets, decodeAcct, ixBuy, ixsAttest,
  createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, sendTx, send, errText } from './_lib.js';
import { RB, RB_HASH, DAY, Engine, KIND, termsHash, encodeMsg } from '../public/engine.js';

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!process.env.SETUP_TOKEN || url.searchParams.get('token') !== process.env.SETUP_TOKEN) return send(res, 403, { error: 'forbidden' });
  if (url.searchParams.get('step') === 'check') {
    const { execFileSync } = await import('child_process'); const fs = await import('fs'); const crypto = await import('crypto');
    const out = {};
    for (const f of ['app.js', 'engine.js']) {
      const code = await (await fetch(`https://${req.headers.host}/${f}`)).text();
      fs.writeFileSync('/tmp/' + f.replace('.js', '.mjs'), code);
      try { execFileSync(process.execPath, ['--check', '/tmp/' + f.replace('.js', '.mjs')], { stdio: 'pipe' }); out[f] = { syntax: 'ok', bytes: code.length, sha1: crypto.createHash('sha1').update(code).digest('hex') }; }
      catch (e) { out[f] = { syntax: String(e.stderr || e.message).slice(0, 600) }; }
    }
    const mods = { attest: () => import('./attest.js'), buy: () => import('./buy.js'), config: () => import('./config.js'), crank: () => import('./crank.js'), faucet: () => import('./faucet.js'), pause: () => import('./pause.js'), sim: () => import('./sim.js'), submit: () => import('./submit.js'), withdraw: () => import('./withdraw.js'), init: () => import('./init.js') };
    for (const [k, f] of Object.entries(mods)) { try { await f(); out[k] = 'ok'; } catch (e) { out[k] = String(e.message).slice(0, 300); } }
    return send(res, 200, out);
  }
  const c = conn(), pid = PROGRAM_ID(), mint = MINT(), sp = keys.sponsor(), engine = keys.engine(), fw = feeWallets(mint), vault = ata(vaultAuth(pid), mint);
  const steps = []; const log = (s, o) => steps.push(Object.assign({ step: s }, o));
  try {
    const bot = Keypair.generate(), T = RB.tiers[0];
    const identity = identityOf('selftest|' + bot.publicKey.toBase58()), acct = acctPda(identity, T.id, pid), tok = ata(bot.publicKey, mint);
    const t0 = Date.UTC(2026, 11, 1, 7);
    const terms = { id: acct.toBase58(), owner: bot.publicKey.toBase58(), tier: T.id, t0, rv: RB.version, rulebook: RB_HASH, identity };
    terms.hash = termsHash(terms);
    log('buy', { tx: await sendTx(c, new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, tok, bot.publicKey, mint),
      createMintToInstruction(mint, tok, sp.publicKey, 50_000_000n),
      ixBuy({ pid, payer: sp.publicKey, trader: bot.publicKey, traderToken: tok, acct, tier: T.id, termsHex: terms.hash, identityHex: identity, fw, vault })), [sp, bot]) });
    const e = new Engine(terms); let t = t0, px = 265000, n = 1; let done = -1;
    const day = () => { e.push({ t, k: 'open', id: 'p' + n, side: 1, lots: 10, p: px }); px += 1500; t += 60000; e.push({ t, k: 'px', p: px }); e.push({ t, k: 'close', id: 'p' + n++, p: px }); t = (Math.floor(t / DAY) + 1) * DAY + 7 * 3600000; e.push({ t, k: 'clk' }); };
    const submit = async () => {
      for (const d of e.out) {
        if (!KIND[d.kind] || d.seq <= done) continue;
        const { ixs } = ixsAttest({ pid, payer: sp.publicKey, acct, traderToken: tok, vault, msg: encodeMsg(d, acct.toBytes()), engine });
        log(d.kind, { seq: d.seq, payable: d.v.payable, tx: await sendTx(c, new Transaction().add(...ixs), [sp]) }); done = d.seq;
      }
    };
    e.push({ t, k: 'px', p: px }); for (let i = 0; i < 6; i++) day();
    await submit();
    let st = decodeAcct((await c.getAccountInfo(acct, 'confirmed')).data); log('onchain_after_stage2', { status: st.status, commitment: st.commitment });
    if (st.status !== 'FUNDED') return send(res, 200, { ok: false, note: 'queued for a slot (vault capacity) — run the crank after more purchases', steps, account: acct.toBase58() });
    e.push({ t, k: 'slot' }); for (let i = 0; i < 5; i++) day(); t = e.next + 300000; e.push({ t, k: 'clk' });
    await submit();
    st = decodeAcct((await c.getAccountInfo(acct, 'confirmed')).data);
    const bal = await c.getTokenAccountBalance(tok);
    log('onchain_after_payout', { status: st.status, paidCycles: st.paidCycles, paid: st.paid, carry: st.carry, botUsdc: bal.value.uiAmountString });
    send(res, 200, { ok: st.paidCycles === 1 && st.paid === 125_000_000, account: acct.toBase58(), steps });
  } catch (err) { send(res, 500, { ok: false, error: errText(err), steps }); }
}
