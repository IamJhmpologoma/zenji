import { PublicKey, Transaction } from '@solana/web3.js';
import { conn, keys, MINT, ata, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, sendTx, body, send, errText } from './_lib.js';
// Mints 500 test USDC (devnet, no value) to a wallet's token account. Fees are paid by the sponsor.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { wallet } = await body(req); const owner = new PublicKey(wallet); const c = conn(); const sp = keys.sponsor(); const mint = MINT();
    const a = ata(owner, mint);
    const info = await c.getTokenAccountBalance(a).catch(() => null);
    if (info && Number(info.value.amount) > 5_000_000_000) return send(res, 400, { error: 'Faucet limit: balance already above 5,000 test USDC' });
    const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, a, owner, mint), createMintToInstruction(mint, a, sp.publicKey, 500_000_000n));
    const sig = await sendTx(c, tx, [sp]);
    send(res, 200, { sig, tokenAccount: a.toBase58() });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
