import { PublicKey, Transaction, Ed25519Program } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, decodeAcct, decodeConfig, configPda, ixsAttest, sendTx, body, send, errText } from './_lib.js';
import { replay, termsHash, encodeMsg, KIND } from '../public/engine.js';
// Attestation service: replays the account's raw input log through the engine, signs every decision with the
// engine key, and submits the on-chain ones (pass / fail / payout) to the program, which verifies the signature.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { terms, log } = await body(req);
    if (!terms || !Array.isArray(log) || log.length > 60000) throw new Error('bad request');
    if (termsHash(terms) !== terms.hash) throw new Error('terms hash mismatch');
    const c = conn(), pid = PROGRAM_ID(), mint = MINT(), engine = keys.engine(), sp = keys.sponsor();
    const acct = new PublicKey(terms.id);
    const info = await c.getAccountInfo(acct, 'confirmed'); if (!info || !info.owner.equals(pid)) throw new Error('account not found on-chain');
    let st = decodeAcct(info.data);
    if (st.terms !== terms.hash) throw new Error('terms do not match the on-chain account');
    for (let i = 1; i < log.length; i++) if (!(log[i].t >= log[i - 1].t)) throw new Error('log timestamps must not go backwards');
    if (log.some((e) => e.k === 'slot') && ['S1', 'S2', 'AWAIT_SLOT'].includes(st.status)) throw new Error('slot event before the program opened a funded slot');
    const e = replay(terms, log);
    const records = e.out.map((d) => {
      const msg = encodeMsg(d, acct.toBytes());
      const ed = Ed25519Program.createInstructionWithPrivateKey({ privateKey: engine.secretKey, message: msg });
      return { d, msg: Buffer.from(msg).toString('hex'), sig: Buffer.from(ed.data.subarray(48, 112)).toString('hex') };
    });
    const submitted = []; let held = null;
    const cfg = decodeConfig((await c.getAccountInfo(configPda(pid))).data);
    for (const r of records) {
      if (!KIND[r.d.kind] || r.d.seq + 1 <= st.lastSeq) continue;
      if (cfg.paused && (r.d.kind === 'PAYOUT' || r.d.kind === 'SETTLEMENT')) { held = 'Vault paused: payout held until 2-of-3 unpause'; break; }
      const { ixs } = ixsAttest({ pid, payer: sp.publicKey, acct, traderToken: new PublicKey(st.traderToken), vault: ata(vaultAuth(pid), mint), msg: Buffer.from(r.msg, 'hex'), engine });
      try { const sig = await sendTx(c, new Transaction().add(...ixs), [sp]); submitted.push({ seq: r.d.seq, kind: r.d.kind, tx: sig }); }
      catch (err) { held = errText(err); break; }
      st = decodeAcct((await c.getAccountInfo(acct, 'confirmed')).data);
    }
    send(res, 200, { engine: engine.publicKey.toBase58(), records, submitted, held, onchain: st });
  } catch (e) { send(res, 400, { error: errText(e) }); }
}
