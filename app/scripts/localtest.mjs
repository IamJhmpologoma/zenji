// End-to-end test of the real compiled program in a local Solana VM (LiteSVM).
// Runs: init → buy (fee split) → engine-signed Stage 1/2 passes → slot gate → payout → rejections.
import { LiteSVM, FailedTransactionMetadata } from 'litesvm';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { MINT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction } from '@solana/spl-token';
import * as L from '../api/_lib.js';
import { Engine, RB, RB_HASH, termsHash, encodeMsg, KIND, DAY } from '../public/engine.js';

const svm = new LiteSVM();
const progKp = Keypair.generate(), pid = progKp.publicKey;
svm.addProgramFromFile(pid, new URL('../../program/target/deploy/zenji.so', import.meta.url).pathname);
const payer = Keypair.generate(), engine = Keypair.generate(), mintKp = Keypair.generate();
const sigs = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const owners = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const trader = Keypair.generate();
svm.airdrop(payer.publicKey, 10_000_000_000n);
let ok = 0, fail = 0;
const check = (c, m) => { if (c) { ok++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
function run(ixs, signers, expectFail) {
  const tx = new Transaction().add(...ixs); tx.feePayer = payer.publicKey; tx.recentBlockhash = svm.latestBlockhash(); tx.sign(payer, ...signers);
  const r = svm.sendTransaction(tx); svm.expireBlockhash();
  const failed = r instanceof FailedTransactionMetadata;
  if (failed && !expectFail) { console.log(r.meta().logs().join('\n')); throw new Error('tx failed: ' + r.err()); }
  return failed ? { failed, logs: r.meta().logs(), err: String(r.err()) } : { failed, logs: r.logs() };
}
const mint = mintKp.publicKey, ata = (o) => L.ata(o, mint);
const tokenBal = (a) => Number(Buffer.from(svm.getAccount(a).data).readBigUInt64LE(64));
const acctState = (a) => L.decodeAcct(Buffer.from(svm.getAccount(a).data));
const cfgState = () => L.decodeConfig(Buffer.from(svm.getAccount(L.configPda(pid)).data));

console.log('Setup');
run([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint, space: MINT_SIZE, lamports: Number(svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE))), programId: TOKEN_PROGRAM_ID }),
  createInitializeMint2Instruction(mint, 6, payer.publicKey, null)], [mintKp]);
const vault = ata(L.vaultAuth(pid)), fw = { ops: ata(owners[0].publicKey), emerg: ata(owners[1].publicKey), tax: ata(owners[2].publicKey) };
run([L.vaultAuth(pid), ...owners.map(o => o.publicKey), trader.publicKey].map(o => L.createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(o), o, mint)), []);
run([L.createMintToInstruction(mint, vault, payer.publicKey, 2_000_000_000n), L.createMintToInstruction(mint, ata(trader.publicKey), payer.publicKey, 1_000_000_000n)], []);
run([L.ixInitialize({ pid, payer: payer.publicKey, mint, vault, ...fw, engine: engine.publicKey, signers: sigs.map(s => s.publicKey), cycleMs: RB.cycleDays * DAY })], []);
check(cfgState().engine === engine.publicKey.toBase58(), 'initialized with engine key');

console.log('Buy $2.5K challenge');
const identity = L.identityOf(trader.publicKey.toBase58()), acct = L.acctPda(identity, 1, pid);
const t0 = Date.UTC(2026, 11, 1, 7);
const terms = { id: acct.toBase58(), owner: trader.publicKey.toBase58(), tier: 1, t0, rv: 1, rulebook: RB_HASH, identity };
terms.hash = termsHash(terms);
const buyIx = () => L.ixBuy({ pid, payer: payer.publicKey, trader: trader.publicKey, traderToken: ata(trader.publicKey), acct, tier: 1, termsHex: terms.hash, identityHex: identity, fw, vault });
run([buyIx()], [trader]);
check(tokenBal(vault) === 2_000_000_000 + 11_250_000, 'vault received 45% ($11.25)');
check(tokenBal(fw.ops) === 10_000_000 && tokenBal(fw.emerg) === 2_500_000 && tokenBal(fw.tax) === 1_250_000, 'ops 40% / emergency 10% / tax 5%');
check(acctState(acct).status === 'S1' && acctState(acct).terms === terms.hash, 'account S1 with terms hash on-chain');
check(run([buyIx()], [trader], true).failed, 'second active account for same identity+tier rejected (C1-3)');
check(run([L.ixBuy({ pid, payer: payer.publicKey, trader: trader.publicKey, traderToken: ata(trader.publicKey), acct: L.acctPda(identity, 5, pid), tier: 5, termsHex: terms.hash, identityHex: identity, fw, vault })], [trader], true).failed, '$50K tier closed in pilot');

// Drive the engine: 3 winning days per stage, then 5 funded days, then a cycle.
const e = new Engine(terms); const log = []; let t = t0, px = 265000, n = 1;
const push = (ev) => { log.push(ev); return e.push(ev); };
const day = () => { push({ t, k: 'open', id: 'p' + n, side: 1, lots: 10, p: px }); px += 1500; t += 60000; push({ t, k: 'px', p: px }); push({ t, k: 'close', id: 'p' + n++, p: px }); t = (Math.floor(t / DAY) + 1) * DAY + 7 * 3600000; push({ t, k: 'clk' }); };
const submit = (d, expectFail) => { const { ixs } = L.ixsAttest({ pid, payer: payer.publicKey, acct, traderToken: ata(trader.publicKey), vault, msg: encodeMsg(d, acct.toBytes()), engine }); return run(ixs, [], expectFail); };
const onchain = () => e.out.filter(d => KIND[d.kind]);
push({ t, k: 'px', p: px }); for (let i = 0; i < 6; i++) day();
console.log('Engine decisions:', onchain().map(d => d.kind).join(', '));
for (const d of onchain()) submit(d);
check(acctState(acct).status === 'FUNDED' && acctState(acct).commitment === 250_000_000, 'Stage 2 pass opened funded slot, committed 2 × $125');
check(cfgState().committed === 250_000_000, 'config committed total');

console.log('Signature checks');
const fake = Keypair.generate();
const sp = onchain()[0];
const forged = L.ixsAttest({ pid, payer: payer.publicKey, acct, traderToken: ata(trader.publicKey), vault, msg: encodeMsg({ ...sp, seq: 999 }, acct.toBytes()), engine: fake });
check(run(forged.ixs, [], true).failed, 'decision signed by a non-engine key rejected');
check(submit(onchain()[0], true).failed, 'replayed (stale sequence) decision rejected');
const noSig = L.ixsAttest({ pid, payer: payer.publicKey, acct, traderToken: ata(trader.publicKey), vault, msg: encodeMsg(onchain()[0], acct.toBytes()), engine });
check(run([noSig.ixs[1]], [], true).failed, 'attest without Ed25519 instruction rejected');

push({ t, k: 'slot' }); for (let i = 0; i < 5; i++) day();
const cyc = e.next + 300000; t = cyc; push({ t, k: 'clk' });
const pay = onchain().filter(d => d.kind === 'PAYOUT');
check(pay.length === 1, 'engine produced a payout: ' + (pay[0] ? `$${pay[0].v.payable / 100}` : 'none'));
const before = tokenBal(ata(trader.publicKey));
// tamper: same signed decision but bigger amount must fail
const big = { ...pay[0], v: { ...pay[0].v, payable: 999999 } };
check(submit(big, true).failed, 'payout above cycle cap rejected');
submit(pay[0]);
check(tokenBal(ata(trader.publicKey)) - before === 125_000_000, 'trader received $125 from vault');
const st = acctState(acct);
check(st.paidCycles === 1 && st.carry === pay[0].v.carryOut * 10000, 'paid cycles 1, carry recorded on-chain');
check(cfgState().owed === st.carry, 'owed total tracks carry');

console.log('Pause (2-of-3) and no admin withdrawal');
check(run([L.ixSetPause({ pid, flag: 1, signers: [sigs[0].publicKey] })], [sigs[0]], true).failed, 'pause with 1 signer rejected');
run([L.ixSetPause({ pid, flag: 1, signers: [sigs[0].publicKey, sigs[2].publicKey] })], [sigs[0], sigs[2]]);
check(cfgState().paused, 'paused with 2 signers');
check(run([buyIx()], [trader], true).failed, 'purchases blocked while paused');
run([L.ixSetPause({ pid, flag: 0, signers: [sigs[1].publicKey, sigs[2].publicKey] })], [sigs[1], sigs[2]]);
const wd = new (await import('@solana/web3.js')).TransactionInstruction({ programId: pid, data: Buffer.from([9]), keys: [] });
check(run([wd], [], true).failed, 'admin withdrawal instruction does not exist');

console.log('Slot gate queue');
const t2 = Keypair.generate(); run([L.createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(t2.publicKey), t2.publicKey, mint), L.createMintToInstruction(mint, ata(t2.publicKey), payer.publicKey, 1_000_000_000n)], []);
const id2 = L.identityOf(t2.publicKey.toBase58()), acct2 = L.acctPda(id2, 4, pid);
const terms2 = { id: acct2.toBase58(), owner: t2.publicKey.toBase58(), tier: 4, t0, rv: 1, rulebook: RB_HASH, identity: id2 }; terms2.hash = termsHash(terms2);
const buy2 = () => L.ixBuy({ pid, payer: payer.publicKey, trader: t2.publicKey, traderToken: ata(t2.publicKey), acct: acct2, tier: 4, termsHex: terms2.hash, identityHex: id2, fw, vault });
run([buy2()], [t2]);
// Drain free capacity: free = vault - committed - owed. Commit a lot by queuing nothing; instead check with real numbers.
const free = tokenBal(vault) - cfgState().committed - cfgState().owed;
console.log('  free capacity $' + free / 1e6, '· $25K needs $2,000');
const e2 = new Engine(terms2); const sub2 = (d, x) => run(L.ixsAttest({ pid, payer: payer.publicKey, acct: acct2, traderToken: ata(t2.publicKey), vault, msg: encodeMsg(d, acct2.toBytes()), engine }).ixs, [], x);
let tt = t0; let p2 = 265000; let k = 1;
e2.push({ t: tt, k: 'px', p: p2 });
for (let i = 0; i < 6; i++) { e2.push({ t: tt, k: 'open', id: 'q' + k, side: 1, lots: 100, p: p2 }); p2 += 2500; tt += 60000; e2.push({ t: tt, k: 'close', id: 'q' + k++, p: p2 }); tt = (Math.floor(tt / DAY) + 1) * DAY + 7 * 3600000; e2.push({ t: tt, k: 'clk' }); }
for (const d of e2.out.filter(d => KIND[d.kind])) sub2(d);
const s2 = acctState(acct2).status;
check(free >= 2_000_000_000 ? s2 === 'FUNDED' : s2 === 'AWAIT_SLOT', `$25K pass → ${s2} (free $${free / 1e6})`);
if (s2 === 'AWAIT_SLOT') {
  check(cfgState().tierPaused[3], '$25K sales paused while queued');
  run([L.createMintToInstruction(mint, vault, payer.publicKey, 2_000_000_000n)], []);
  run([L.ixOpenFromQueue({ pid, acct: acct2, vault })], []);
  check(acctState(acct2).status === 'FUNDED' && !cfgState().tierPaused[3], 'queue crank opened slot after vault top-up; sales resumed');
}
console.log(`\n${ok} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
