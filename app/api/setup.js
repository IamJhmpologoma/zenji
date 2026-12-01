// One-time devnet bootstrap, protected by SETUP_TOKEN. Steps (POST ?step=...):
//   status  — balances and what exists
//   airdrop — request devnet SOL for the sponsor
//   buffer  — create/resume the program buffer and write the bytecode in chunks (upgradeable loader)
//   deploy  — deploy the buffer to the program address
//   init    — create test-USDC mint, vault + fee token accounts, initialize config, seed the reserve
import {
  PublicKey, SystemProgram, Transaction, TransactionInstruction, Keypair, ComputeBudgetProgram,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import { MINT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction } from '@solana/spl-token';
import {
  conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, configPda, feeWallets, ixInitialize,
  createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, sendTx, send, errText, decodeConfig,
} from './_lib.js';
import programB64, { check as checkChunks, SO_SHA256 } from './_program.js';
import crypto from 'crypto';
import { RB, DAY } from '../public/engine.js';

const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
import zlib from 'zlib';
const so = () => { const ok = checkChunks(); if (ok.includes(false)) throw new Error('program chunk checksum failed: ' + JSON.stringify(ok)); const b = zlib.gunzipSync(Buffer.from(programB64, 'base64')); if (crypto.createHash('sha256').update(b).digest('hex') !== SO_SHA256) throw new Error('program sha256 mismatch'); return b; };
const bufferKp = () => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.BUFFER_SECRET)));
const CHUNK = 900;

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!process.env.SETUP_TOKEN || url.searchParams.get('token') !== process.env.SETUP_TOKEN) return send(res, 403, { error: 'forbidden' });
  const step = url.searchParams.get('step') || 'status';
  const c = conn(), sp = keys.sponsor();
  try {
    if (step === 'status') {
      const pid = PROGRAM_ID(), buf = bufferKp().publicKey;
      const [bal, prog, b, cfg] = await Promise.all([c.getBalance(sp.publicKey), c.getAccountInfo(pid), c.getAccountInfo(buf), c.getAccountInfo(configPda(pid))]);
      return send(res, 200, { sponsor: sp.publicKey.toBase58(), sol: bal / LAMPORTS_PER_SOL, programDeployed: !!prog?.executable, buffer: b ? b.data.length : 0,
        soBytes: so().length, needSol: (await c.getMinimumBalanceForRentExemption(45 + so().length)) / LAMPORTS_PER_SOL * 2 + 0.05,
        initialized: !!cfg, config: cfg ? decodeConfig(cfg.data) : null });
    }
    if (step === 'airdrop') {
      const amt = Number(url.searchParams.get('sol') || 2);
      const sig = await c.requestAirdrop(sp.publicKey, amt * LAMPORTS_PER_SOL);
      await c.confirmTransaction(sig, 'confirmed');
      return send(res, 200, { sig, sol: (await c.getBalance(sp.publicKey)) / LAMPORTS_PER_SOL });
    }
    if (step === 'buffer') {
      const data = so(), bk = bufferKp(), size = 37 + data.length;
      let info = await c.getAccountInfo(bk.publicKey);
      if (!info) {
        const lamports = await c.getMinimumBalanceForRentExemption(size);
        const init = new TransactionInstruction({ programId: LOADER, data: Buffer.from([0, 0, 0, 0]), keys: [
          { pubkey: bk.publicKey, isSigner: false, isWritable: true }, { pubkey: sp.publicKey, isSigner: false, isWritable: false }] });
        await sendTx(c, new Transaction().add(SystemProgram.createAccount({ fromPubkey: sp.publicKey, newAccountPubkey: bk.publicKey, lamports, space: size, programId: LOADER }), init), [sp, bk]);
        info = await c.getAccountInfo(bk.publicKey);
      }
      const have = info.data.subarray(37);
      const todo = [];
      for (let off = 0; off < data.length; off += CHUNK) {
        const part = data.subarray(off, off + CHUNK);
        if (!Buffer.from(have.subarray(off, off + part.length)).equals(part)) todo.push(off);
      }
      const deadline = Date.now() + 240000; let written = 0, failed = 0;
      for (let i = 0; i < todo.length && Date.now() < deadline; i += 16) {
        const batch = todo.slice(i, i + 16);
        const { blockhash } = await c.getLatestBlockhash('confirmed');
        const sigs = await Promise.all(batch.map(async (off) => {
          const part = data.subarray(off, off + CHUNK), d = Buffer.alloc(16 + part.length);
          d.writeUInt32LE(1, 0); d.writeUInt32LE(off, 4); d.writeBigUInt64LE(BigInt(part.length), 8); part.copy(d, 16);
          const tx = new Transaction().add(new TransactionInstruction({ programId: LOADER, data: d, keys: [
            { pubkey: bk.publicKey, isSigner: false, isWritable: true }, { pubkey: sp.publicKey, isSigner: true, isWritable: false }] }));
          tx.feePayer = sp.publicKey; tx.recentBlockhash = blockhash; tx.sign(sp);
          try { return await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }); } catch { failed++; return null; }
        }));
        await Promise.all(sigs.filter(Boolean).map((s) => c.confirmTransaction(s, 'confirmed').then(() => written++).catch(() => failed++)));
      }
      return send(res, 200, { chunksTotal: Math.ceil(data.length / CHUNK), remainingBefore: todo.length, written, failed, rerunIfRemaining: todo.length - written > 0 });
    }
    if (step === 'deploy') {
      const pk = keys.program(), bk = bufferKp(), data = so();
      const [programData] = PublicKey.findProgramAddressSync([pk.publicKey.toBuffer()], LOADER);
      const d = Buffer.alloc(12); d.writeUInt32LE(2, 0); d.writeBigUInt64LE(BigInt(data.length + 8192), 4);
      const tx = new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
        SystemProgram.createAccount({ fromPubkey: sp.publicKey, newAccountPubkey: pk.publicKey, lamports: await c.getMinimumBalanceForRentExemption(36), space: 36, programId: LOADER }),
        new TransactionInstruction({ programId: LOADER, data: d, keys: [
          { pubkey: sp.publicKey, isSigner: true, isWritable: true }, { pubkey: programData, isSigner: false, isWritable: true },
          { pubkey: pk.publicKey, isSigner: false, isWritable: true }, { pubkey: bk.publicKey, isSigner: false, isWritable: true },
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: sp.publicKey, isSigner: true, isWritable: false }] }));
      const sig = await sendTx(c, tx, [sp, pk]);
      return send(res, 200, { deployed: true, sig, programId: pk.publicKey.toBase58() });
    }
    if (step === 'init') {
      const pid = PROGRAM_ID(), mk = keys.mint(), mint = mk.publicKey, fw = feeWallets(mint), vault = ata(vaultAuth(pid), mint), out = {};
      if (!(await c.getAccountInfo(mint))) {
        out.mint = await sendTx(c, new Transaction().add(
          SystemProgram.createAccount({ fromPubkey: sp.publicKey, newAccountPubkey: mint, space: MINT_SIZE, lamports: await c.getMinimumBalanceForRentExemption(MINT_SIZE), programId: TOKEN_PROGRAM_ID }),
          createInitializeMint2Instruction(mint, 6, sp.publicKey, null)), [sp, mk]);
      }
      out.accounts = await sendTx(c, new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, vault, vaultAuth(pid), mint),
        ...fw.owners.map((o) => createAssociatedTokenAccountIdempotentInstruction(sp.publicKey, ata(o.publicKey, mint), o.publicKey, mint))), [sp]);
      if (!(await c.getAccountInfo(configPda(pid)))) {
        out.init = await sendTx(c, new Transaction().add(ixInitialize({ pid, payer: sp.publicKey, mint, vault, ops: fw.ops, emerg: fw.emerg, tax: fw.tax,
          engine: keys.engine().publicKey, signers: keys.signers().map((k) => k.publicKey), cycleMs: RB.cycleDays * DAY })), [sp]);
        const reserve = BigInt(Number(process.env.RESERVE_USDC || 3000)) * 1_000_000n;
        out.reserve = await sendTx(c, new Transaction().add(createMintToInstruction(mint, vault, sp.publicKey, reserve)), [sp]);
      }
      return send(res, 200, out);
    }
    send(res, 400, { error: 'unknown step' });
  } catch (e) { send(res, 500, { error: errText(e), step }); }
}
