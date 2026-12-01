import { Transaction, TransactionInstruction } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, configPda, send, errText } from './_lib.js';
// Sends a real transaction that tries an "admin withdraw" instruction. The program has no such instruction,
// so it fails on-chain; the failed transaction is the proof.
export default async function handler(req, res) {
  try {
    const c = conn(), pid = PROGRAM_ID(), sp = keys.sponsor();
    const ix = new TransactionInstruction({ programId: pid, data: Buffer.from([9]), keys: [
      { pubkey: configPda(pid), isSigner: false, isWritable: true }, { pubkey: ata(vaultAuth(pid), MINT()), isSigner: false, isWritable: true },
      { pubkey: sp.publicKey, isSigner: true, isWritable: true }] });
    const tx = new Transaction().add(ix); tx.feePayer = sp.publicKey;
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed'); tx.recentBlockhash = blockhash; tx.sign(sp);
    const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
    send(res, 200, { rejected: !!r.value.err, sig, reason: r.value.err ? 'Program rejected the instruction: no withdrawal path exists' : null });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
