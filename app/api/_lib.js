// Shared server helpers: keys, PDAs, instruction builders, on-chain decoding.
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY, ComputeBudgetProgram,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
} from '@solana/spl-token';
import { RB, KIND, encodeMsg, sha256 } from '../public/engine.js';

export const RPC = process.env.SOLANA_RPC || 'https://api.devnet.solana.com';
export const conn = () => new Connection(RPC, 'confirmed');

const kp = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(v)));
};
export const keys = {
  sponsor: () => kp('SPONSOR_SECRET'), // fee payer, mint authority, upgrade authority (devnet only)
  engine: () => kp('ENGINE_SECRET'),   // attestation signing key
  program: () => kp('PROGRAM_SECRET'), // program address keypair (used once, at deploy)
  mint: () => kp('MINT_SECRET'),       // test-USDC mint address keypair
  signers: () => ['SIGNER_A_SECRET', 'SIGNER_B_SECRET', 'SIGNER_C_SECRET'].map(kp), // 2-of-3 pause keys
  ops: () => ['OPS_SECRET', 'EMERG_SECRET', 'TAX_SECRET'].map(kp), // owners of fee-split wallets
};
export const PROGRAM_ID = () => new PublicKey(process.env.PROGRAM_ID);
export const MINT = () => new PublicKey(process.env.MINT_ID);
export const configPda = (pid = PROGRAM_ID()) => PublicKey.findProgramAddressSync([Buffer.from('config')], pid)[0];
export const vaultAuth = (pid = PROGRAM_ID()) => PublicKey.findProgramAddressSync([Buffer.from('vault')], pid)[0];
export const acctPda = (identityHex, tier, pid = PROGRAM_ID()) =>
  PublicKey.findProgramAddressSync([Buffer.from('acct'), Buffer.from(identityHex, 'hex'), Buffer.from([tier])], pid)[0];
export const ata = (owner, mint = MINT()) => getAssociatedTokenAddressSync(mint, owner, true);
export const identityOf = (wallet) => sha256('zenji-kyc-demo-salt|' + wallet); // KYC stand-in: salted hash only

export function feeWallets(mint = MINT()) {
  const [o, e, t] = keys.ops();
  return { ops: ata(o.publicKey, mint), emerg: ata(e.publicKey, mint), tax: ata(t.publicKey, mint), owners: [o, e, t] };
}

// ---------- instruction builders ----------
export function ixInitialize({ pid, payer, mint, vault, ops, emerg, tax, engine, signers, cycleMs }) {
  const d = Buffer.alloc(1 + 32 + 96 + 96 + 1 + 8);
  let o = 0; d[o++] = 0;
  engine.toBuffer().copy(d, o); o += 32;
  for (const s of signers) { s.toBuffer().copy(d, o); o += 32; }
  for (const T of RB.tiers) { d.writeBigUInt64LE(BigInt(T.fee) * 10000n, o); d.writeBigUInt64LE(BigInt(T.cap) * 10000n, o + 8); o += 16; }
  d[o++] = RB.tiers.reduce((m, T, i) => m | (T.funded ? 1 << i : 0), 0);
  d.writeBigUInt64LE(BigInt(cycleMs), o);
  return new TransactionInstruction({
    programId: pid, data: d,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: configPda(pid), isSigner: false, isWritable: true },
      { pubkey: vaultAuth(pid), isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: ops, isSigner: false, isWritable: false },
      { pubkey: emerg, isSigner: false, isWritable: false },
      { pubkey: tax, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

export function ixBuy({ pid, payer, trader, traderToken, acct, tier, termsHex, identityHex, fw, vault }) {
  const d = Buffer.alloc(1 + 1 + 32 + 32 + 2);
  d[0] = 1; d[1] = tier; Buffer.from(termsHex, 'hex').copy(d, 2); Buffer.from(identityHex, 'hex').copy(d, 34); d.writeUInt16LE(RB.version, 66);
  return new TransactionInstruction({
    programId: pid, data: d,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: trader, isSigner: true, isWritable: false },
      { pubkey: traderToken, isSigner: false, isWritable: true },
      { pubkey: acct, isSigner: false, isWritable: true },
      { pubkey: configPda(pid), isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: fw.ops, isSigner: false, isWritable: true },
      { pubkey: fw.emerg, isSigner: false, isWritable: true },
      { pubkey: fw.tax, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

/** Ed25519 precompile instruction (engine signs the message) + the program's attest instruction. */
export function ixsAttest({ pid, payer, acct, traderToken, vault, msg, engine }) {
  const edIx = Ed25519Program.createInstructionWithPrivateKey({ privateKey: engine.secretKey, message: msg });
  const signature = Buffer.from(edIx.data.subarray(48, 112)).toString('hex');
  const ix = new TransactionInstruction({
    programId: pid, data: Buffer.concat([Buffer.from([2]), Buffer.from(msg)]),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: configPda(pid), isSigner: false, isWritable: true },
      { pubkey: acct, isSigner: false, isWritable: true },
      { pubkey: vaultAuth(pid), isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: traderToken, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    ],
  });
  return { ixs: [edIx, ix], signature };
}

export function ixOpenFromQueue({ pid, acct, vault }) {
  return new TransactionInstruction({
    programId: pid, data: Buffer.from([3]),
    keys: [
      { pubkey: configPda(pid), isSigner: false, isWritable: true },
      { pubkey: acct, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: false },
    ],
  });
}

export function ixSetPause({ pid, flag, signers }) {
  return new TransactionInstruction({
    programId: pid, data: Buffer.from([4, flag ? 1 : 0]),
    keys: [{ pubkey: configPda(pid), isSigner: false, isWritable: true },
      ...signers.map((s) => ({ pubkey: s, isSigner: true, isWritable: false }))],
  });
}

export { createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, ComputeBudgetProgram, KIND, encodeMsg };

// ---------- decoding ----------
const STATUS = ['NONE', 'S1', 'S2', 'AWAIT_SLOT', 'FUNDED', 'SETTLING', 'FAILED', 'CLOSED'];
const pk = (b, o) => new PublicKey(b.subarray(o, o + 32)).toBase58();
export function decodeConfig(b) {
  const u64 = (o) => Number(b.readBigUInt64LE(o)), u32 = (o) => b.readUInt32LE(o);
  return {
    paused: b[1] === 1, engine: pk(b, 2), signers: [0, 1, 2].map((i) => pk(b, 34 + i * 32)), mint: pk(b, 130), vault: pk(b, 162),
    ops: pk(b, 194), emergency: pk(b, 226), tax: pk(b, 258), committed: u64(292), owed: u64(300), paidTotal: u64(308),
    purchases: u32(316), passes: u32(320), fails: u32(324), payouts: u32(328),
    tierPaused: [0, 1, 2, 3, 4, 5].map((i) => b[332 + i] === 1),
    queueHead: [0, 1, 2, 3, 4, 5].map((i) => u32(338 + i * 4)), queueTail: [0, 1, 2, 3, 4, 5].map((i) => u32(362 + i * 4)),
    cycleMs: u64(483),
  };
}
export function decodeAcct(b) {
  const u64 = (o) => Number(b.readBigUInt64LE(o)), u32 = (o) => b.readUInt32LE(o);
  return {
    status: STATUS[b[0]], tier: b[1], paidCycles: b[3], trader: pk(b, 4), traderToken: pk(b, 36),
    terms: b.subarray(68, 100).toString('hex'), identity: b.subarray(100, 132).toString('hex'),
    lastSeq: u32(132), commitment: u64(136), carry: u64(144), paid: u64(152), ticket: u32(160),
    lastCycleT: u64(164), cycleNo: u32(172), createdAt: u64(176),
  };
}

// ---------- http helpers ----------
export async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = []; for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString('utf8'); return s ? JSON.parse(s) : {};
}
export function send(res, code, obj) { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(obj)); }
export function errText(e) {
  const logs = e?.logs || e?.transactionLogs || [];
  const custom = String(e?.message || e).match(/custom program error: (0x[0-9a-f]+)/i);
  const names = ['AlreadyInitialized', 'NotInitialized', 'BadAccount', 'Paused', 'TierClosed', 'TierSalesPaused', 'AlreadyActive', 'MissingSignature', 'BadSignature', 'BadMessage', 'StaleSequence', 'WrongState', 'CycleOrder', 'CycleTooSoon', 'AboveCap', 'LifetimeReached', 'BelowMinimum', 'VaultShort', 'NotQueueHead', 'NeedTwoSigners'];
  if (custom) { const n = parseInt(custom[1], 16) - 6000; if (names[n]) return `Program rejected: ${names[n]}`; }
  return String(e?.message || e).slice(0, 300) + (logs.length ? ' | ' + logs.slice(-3).join(' | ') : '');
}

export async function sendTx(c, tx, signers) {
  tx.feePayer = tx.feePayer || signers[0].publicKey;
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error('Transaction failed: ' + JSON.stringify(r.value.err));
  return sig;
}
