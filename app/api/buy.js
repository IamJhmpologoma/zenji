import { PublicKey, Transaction } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, acctPda, identityOf, feeWallets, ixBuy, createAssociatedTokenAccountIdempotentInstruction, body, send, errText } from './_lib.js';
import { RB, RB_HASH, termsHash } from '../public/engine.js';
// Builds the purchase transaction, co-signed by the fee sponsor. The trader signs it in the browser.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { wallet, tier, t0 } = await body(req);
    const owner = new PublicKey(wallet); const T = RB.tiers.find((x) => x.id === +tier); if (!T) throw new Error('bad tier');
    const pid = PROGRAM_ID(), mint = MINT(), sp = keys.sponsor(), c = conn();
    const identity = identityOf(owner.toBase58()); const acct = acctPda(identity, T.id, pid);
    const terms = { id: acct.toBase58(), owner: owner.toBase58(), tier: T.id, t0: Number(t0), rv: RB.version, rulebook: RB_HASH, identity };
    terms.hash = termsHash(terms);
    const fw = feeWallets(mint), vault = ata((await import('./_lib.js')).vaultAuth(pid), mint);
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, ata(owner, mint), owner, mint),
      ixBuy({ pid, payer: sp.publicKey, trader: owner, traderToken: ata(owner, mint), acct, tier: T.id, termsHex: terms.hash, identityHex: identity, fw, vault }));
    tx.feePayer = sp.publicKey; tx.recentBlockhash = (await c.getLatestBlockhash('confirmed')).blockhash;
    tx.partialSign(sp);
    send(res, 200, { tx: tx.serialize({ requireAllSignatures: false }).toString('base64'), terms, acct: acct.toBase58(), identity });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
