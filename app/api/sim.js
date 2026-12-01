import { Keypair, Transaction } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, acctPda, identityOf, feeWallets, decodeConfig, configPda, ixBuy, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, sendTx, body, send, errText } from './_lib.js';
import { RB, RB_HASH, termsHash } from '../public/engine.js';
// Simulated traders: real on-chain purchases from fresh bot wallets, so the vault fills like it would in the pilot.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { n } = await body(req); const count = Math.min(5, Math.max(1, +n || 3));
    const c = conn(), pid = PROGRAM_ID(), mint = MINT(), sp = keys.sponsor(), fw = feeWallets(mint), vault = ata(vaultAuth(pid), mint);
    const cfg = decodeConfig((await c.getAccountInfo(configPda(pid))).data);
    const open = RB.tiers.filter((T, i) => T.funded && !cfg.tierPaused[i]); if (!open.length) throw new Error('All tiers paused');
    const results = await Promise.all(Array.from({ length: count }, async (_, i) => {
      const bot = Keypair.generate(), T = open[Math.floor(Math.random() * open.length)];
      const identity = identityOf('bot|' + bot.publicKey.toBase58()), acct = acctPda(identity, T.id, pid);
      const terms = { id: acct.toBase58(), owner: bot.publicKey.toBase58(), tier: T.id, t0: Date.now(), rv: RB.version, rulebook: RB_HASH, identity };
      const h = termsHash(terms);
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, ata(bot.publicKey, mint), bot.publicKey, mint),
        createMintToInstruction(mint, ata(bot.publicKey, mint), sp.publicKey, BigInt(T.fee) * 10000n),
        ixBuy({ pid, payer: sp.publicKey, trader: bot.publicKey, traderToken: ata(bot.publicKey, mint), acct, tier: T.id, termsHex: h, identityHex: identity, fw, vault }));
      try { return { tier: T.name, fee: T.fee, sig: await sendTx(c, tx, [sp, bot]) }; } catch (e) { return { tier: T.name, error: errText(e) }; }
    }));
    send(res, 200, { results });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
