import { LiteSVM, FailedTransactionMetadata } from 'litesvm';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram, SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import fs from 'fs';
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const svm = new LiteSVM(); const sp = Keypair.generate(), bk = Keypair.generate(), pk = Keypair.generate();
svm.airdrop(sp.publicKey, 5_000_000_000n);
const data = fs.readFileSync('../program/target/deploy/zenji.so'); const size = 37 + data.length;
const run = (ixs, s) => { const tx = new Transaction().add(...ixs); tx.feePayer = sp.publicKey; tx.recentBlockhash = svm.latestBlockhash(); tx.sign(sp, ...s); const r = svm.sendTransaction(tx); svm.expireBlockhash(); if (r instanceof FailedTransactionMetadata) { console.log(r.meta().logs()); throw new Error(String(r.err())); } };
run([SystemProgram.createAccount({ fromPubkey: sp.publicKey, newAccountPubkey: bk.publicKey, lamports: Number(svm.minimumBalanceForRentExemption(BigInt(size))), space: size, programId: LOADER }),
  new TransactionInstruction({ programId: LOADER, data: Buffer.from([0,0,0,0]), keys: [{ pubkey: bk.publicKey, isSigner: false, isWritable: true }, { pubkey: sp.publicKey, isSigner: false, isWritable: false }] })], [bk]);
let n = 0;
for (let off = 0; off < data.length; off += 900) { const part = data.subarray(off, off + 900), d = Buffer.alloc(16 + part.length); d.writeUInt32LE(1, 0); d.writeUInt32LE(off, 4); d.writeBigUInt64LE(BigInt(part.length), 8); part.copy(d, 16);
  const tx = new Transaction().add(new TransactionInstruction({ programId: LOADER, data: d, keys: [{ pubkey: bk.publicKey, isSigner: false, isWritable: true }, { pubkey: sp.publicKey, isSigner: true, isWritable: false }] }));
  tx.feePayer = sp.publicKey; tx.recentBlockhash = svm.latestBlockhash(); tx.sign(sp); if (n === 0) console.log('tx bytes', tx.serialize().length); run(tx.instructions, []); n++; }
console.log('chunks', n);
const [programData] = PublicKey.findProgramAddressSync([pk.publicKey.toBuffer()], LOADER);
const d = Buffer.alloc(12); d.writeUInt32LE(2, 0); d.writeBigUInt64LE(BigInt(data.length + 8192), 4);
run([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), SystemProgram.createAccount({ fromPubkey: sp.publicKey, newAccountPubkey: pk.publicKey, lamports: Number(svm.minimumBalanceForRentExemption(36n)), space: 36, programId: LOADER }),
  new TransactionInstruction({ programId: LOADER, data: d, keys: [{ pubkey: sp.publicKey, isSigner: true, isWritable: true }, { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: pk.publicKey, isSigner: false, isWritable: true }, { pubkey: bk.publicKey, isSigner: false, isWritable: true }, { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: sp.publicKey, isSigner: true, isWritable: false }] })], [pk]);
console.log('deployed executable:', svm.getAccount(pk.publicKey).executable, 'SOL spent:', (5_000_000_000 - Number(svm.getBalance(sp.publicKey))) / 1e9);
