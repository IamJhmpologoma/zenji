import { conn, body, send, errText } from './_lib.js';
// Relays a fully signed transaction (sponsor + trader signatures) and waits for confirmation.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { tx } = await body(req); const c = conn();
    const sig = await c.sendRawTransaction(Buffer.from(tx, 'base64'), { maxRetries: 5 });
    const bh = await c.getLatestBlockhash('confirmed');
    const r = await c.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    if (r.value.err) return send(res, 400, { error: 'Transaction failed: ' + JSON.stringify(r.value.err), sig });
    send(res, 200, { sig });
  } catch (e) { send(res, 400, { error: errText(e) }); }
}
