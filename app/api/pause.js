import { Transaction } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, ixSetPause, sendTx, body, send, errText } from './_lib.js';
// Demo multisig: the three pause keys are held here so testers can pick which ones approve.
// The program, not this server, enforces that at least 2 of the 3 configured keys signed.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { pause, signers } = await body(req); const all = keys.signers(); const chosen = (signers || []).map((i) => all[i]).filter(Boolean);
    const c = conn(), sp = keys.sponsor();
    const tx = new Transaction().add(ixSetPause({ pid: PROGRAM_ID(), flag: !!pause, signers: chosen.map((k) => k.publicKey) }));
    tx.feePayer = sp.publicKey;
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed'); tx.recentBlockhash = blockhash; tx.sign(sp, ...chosen);
    const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
    if (r.value.err) return send(res, 200, { ok: false, sig, reason: 'Program rejected: NeedTwoSigners (on-chain)' });
    send(res, 200, { ok: true, sig });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
