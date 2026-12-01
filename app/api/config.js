import { PublicKey } from '@solana/web3.js';
import { RPC, PROGRAM_ID, MINT, configPda, vaultAuth, ata, feeWallets, keys, send } from './_lib.js';
import { RB_HASH } from '../public/engine.js';
export default function handler(req, res) {
  try {
    const pid = PROGRAM_ID(), mint = MINT(), fw = feeWallets(mint);
    send(res, 200, {
      rpc: process.env.PUBLIC_RPC || RPC, cluster: 'devnet', programId: pid.toBase58(), mint: mint.toBase58(),
      config: configPda(pid).toBase58(), vaultAuthority: vaultAuth(pid).toBase58(), vault: ata(vaultAuth(pid), mint).toBase58(),
      feeWallets: { ops: fw.ops.toBase58(), emergency: fw.emerg.toBase58(), tax: fw.tax.toBase58() },
      engine: keys.engine().publicKey.toBase58(), sponsor: keys.sponsor().publicKey.toBase58(),
      signers: keys.signers().map((k) => k.publicKey.toBase58()), rulebookHash: RB_HASH,
    });
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}
