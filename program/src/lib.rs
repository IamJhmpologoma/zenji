//! Zenji prop firm — on-chain program (Solana, native).
//!
//! What this program enforces, with no human in the loop:
//! - C1-1/C1-2  Challenge purchase records tier, terms hash and identity hash, and splits the USDC fee
//!              45% vault / 40% ops / 10% emergency / 5% tax-legal in the same transaction.
//! - C1-3       One active account per identity per tier (account PDA is keyed by identity hash + tier).
//! - AT/EE      Pass, fail and payout decisions are accepted only with a valid Ed25519 signature from the
//!              engine key (verified through the Ed25519 precompile + instructions sysvar), strictly
//!              increasing sequence numbers, and the account's own terms hash.
//! - C2-1/C2-2  A funded slot opens only if free vault USDC >= 2 x the tier's cycle cap; otherwise the
//!              account joins a FIFO queue for its tier and that tier's sales pause until the queue clears.
//! - C2-3/C2-4  Payouts: cycle numbers in order, >= one cycle length apart, within the cycle cap and the
//!              6-cycle lifetime limit; committed, owed (carry) and paid amounts tracked per account.
//! - C2-5       There is NO instruction that moves vault funds anywhere except to a trader's payout account.
//! - C2-6       Pause/unpause needs 2 of the 3 configured signers; pause cannot change balances or terms.
//! - C3         Every state change is logged as a parsable "ZENJI|..." line; state is readable on-chain.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::{instructions as ixs, Sysvar},
};

entrypoint!(process);

const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ED25519_PROGRAM: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

const CONFIG_SIZE: usize = 512;
const ACCT_SIZE: usize = 192;
const MSG_LEN: usize = 133;
const MIN_PAYOUT: u64 = 50_000_000; // $50 in micro-USDC
const LIFETIME: u8 = 6;

// account status
const S1: u8 = 1;
const S2: u8 = 2;
const AWAIT: u8 = 3;
const FUNDED: u8 = 4;
const SETTLING: u8 = 5;
const FAILED: u8 = 6;
const CLOSED: u8 = 7;

// decision kinds (must match engine)
const K_S1_PASS: u8 = 1;
const K_S2_PASS: u8 = 2;
const K_FAIL: u8 = 3;
const K_PAYOUT: u8 = 4;
const K_SKIPPED: u8 = 5;
const K_GRADUATED: u8 = 6;
const K_SETTLEMENT: u8 = 7;

#[repr(u32)]
enum Err {
    AlreadyInitialized = 6000,
    NotInitialized,
    BadAccount,
    Paused,
    TierClosed,
    TierSalesPaused,
    AlreadyActive,
    MissingSignature,
    BadSignature,
    BadMessage,
    StaleSequence,
    WrongState,
    CycleOrder,
    CycleTooSoon,
    AboveCap,
    LifetimeReached,
    BelowMinimum,
    VaultShort,
    NotQueueHead,
    NeedTwoSigners,
}
impl From<Err> for ProgramError {
    fn from(e: Err) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---------- byte helpers ----------
fn rd64(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn wr64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes())
}
fn rd32(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(d[o..o + 4].try_into().unwrap())
}
fn wr32(d: &mut [u8], o: usize, v: u32) {
    d[o..o + 4].copy_from_slice(&v.to_le_bytes())
}
fn rdpk(d: &[u8], o: usize) -> Pubkey {
    Pubkey::new_from_array(d[o..o + 32].try_into().unwrap())
}

// ---------- config layout ----------
mod c {
    pub const INIT: usize = 0;
    pub const PAUSED: usize = 1;
    pub const ENGINE: usize = 2;
    pub const SIGNERS: usize = 34; // 3 x 32
    pub const MINT: usize = 130;
    pub const VAULT: usize = 162;
    pub const OPS: usize = 194;
    pub const EMERG: usize = 226;
    pub const TAX: usize = 258;
    pub const VAULT_BUMP: usize = 290;
    pub const COMMITTED: usize = 292;
    pub const OWED: usize = 300;
    pub const PAID_TOTAL: usize = 308;
    pub const PURCHASES: usize = 316;
    pub const PASSES: usize = 320;
    pub const FAILS: usize = 324;
    pub const PAYOUTS: usize = 328;
    pub const TIER_PAUSED: usize = 332; // 6 x u8
    pub const Q_HEAD: usize = 338; // 6 x u32
    pub const Q_TAIL: usize = 362; // 6 x u32
    pub const TIERS: usize = 386; // 6 x (fee u64, cap u64)
    pub const FUNDED_MASK: usize = 482;
    pub const CYCLE_MS: usize = 483;
}
// ---------- account layout ----------
mod a {
    pub const STATUS: usize = 0;
    pub const TIER: usize = 1;
    pub const BUMP: usize = 2;
    pub const PAID_CYCLES: usize = 3;
    pub const TRADER: usize = 4;
    pub const TRADER_TOKEN: usize = 36;
    pub const TERMS: usize = 68;
    pub const IDENTITY: usize = 100;
    pub const LAST_SEQ: usize = 132;
    pub const COMMIT: usize = 136;
    pub const CARRY: usize = 144;
    pub const PAID: usize = 152;
    pub const TICKET: usize = 160;
    pub const LAST_CYCLE_T: usize = 164;
    pub const CYCLE_NO: usize = 172;
    pub const CREATED: usize = 176;
    pub const RULE_VERSION: usize = 184;
}

fn tier_fee(cfg: &[u8], t: usize) -> u64 {
    rd64(cfg, c::TIERS + t * 16)
}
fn tier_cap(cfg: &[u8], t: usize) -> u64 {
    rd64(cfg, c::TIERS + t * 16 + 8)
}

fn token_amount(acc: &AccountInfo) -> Result<u64, ProgramError> {
    if *acc.owner != TOKEN_PROGRAM {
        return Err(Err::BadAccount.into());
    }
    let d = acc.try_borrow_data()?;
    Ok(rd64(&d, 64))
}

fn transfer<'a>(
    src: &AccountInfo<'a>,
    dst: &AccountInfo<'a>,
    auth: &AccountInfo<'a>,
    token: &AccountInfo<'a>,
    amount: u64,
    seeds: Option<&[&[u8]]>,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(*src.key, false),
            AccountMeta::new(*dst.key, false),
            AccountMeta::new_readonly(*auth.key, true),
        ],
        data,
    };
    let infos = [src.clone(), dst.clone(), auth.clone(), token.clone()];
    match seeds {
        Some(s) => invoke_signed(&ix, &infos, &[s]),
        None => invoke(&ix, &infos),
    }
}

pub fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => initialize(program_id, accounts, rest),
        1 => buy(program_id, accounts, rest),
        2 => attest(program_id, accounts, rest),
        3 => open_from_queue(program_id, accounts),
        4 => set_pause(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn config_key(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"config"], program_id)
}

fn check_config(program_id: &Pubkey, cfg: &AccountInfo) -> ProgramResult {
    if cfg.key != &config_key(program_id).0 || cfg.owner != program_id {
        return Err(Err::BadAccount.into());
    }
    if cfg.try_borrow_data()?[c::INIT] != 1 {
        return Err(Err::NotInitialized.into());
    }
    Ok(())
}

/// 0: initialize — accounts: payer(s,w) config(w) vault_authority vault_token ops emerg tax mint system
/// data: engine[32] signers[3x32] tiers[6x(fee u64,cap u64)] funded_mask u8 cycle_ms u64
fn initialize(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let cfg = next_account_info(it)?;
    let vault_auth = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let ops = next_account_info(it)?;
    let emerg = next_account_info(it)?;
    let tax = next_account_info(it)?;
    let mint = next_account_info(it)?;
    let system = next_account_info(it)?;
    if d.len() != 32 + 96 + 96 + 1 + 8 || !payer.is_signer {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (ck, cbump) = config_key(program_id);
    let (vk, vbump) = Pubkey::find_program_address(&[b"vault"], program_id);
    if cfg.key != &ck || vault_auth.key != &vk {
        return Err(Err::BadAccount.into());
    }
    if cfg.lamports() > 0 {
        return Err(Err::AlreadyInitialized.into());
    }
    // vault token account must be owned by the vault PDA and hold the configured mint
    {
        if *vault.owner != TOKEN_PROGRAM {
            return Err(Err::BadAccount.into());
        }
        let vd = vault.try_borrow_data()?;
        if rdpk(&vd, 0) != *mint.key || rdpk(&vd, 32) != vk {
            return Err(Err::BadAccount.into());
        }
    }
    let rent = Rent::get()?.minimum_balance(CONFIG_SIZE);
    invoke_signed(
        &system_instruction::create_account(payer.key, cfg.key, rent, CONFIG_SIZE as u64, program_id),
        &[payer.clone(), cfg.clone(), system.clone()],
        &[&[b"config", &[cbump]]],
    )?;
    let mut cd = cfg.try_borrow_mut_data()?;
    cd[c::INIT] = 1;
    cd[c::ENGINE..c::ENGINE + 32].copy_from_slice(&d[0..32]);
    cd[c::SIGNERS..c::SIGNERS + 96].copy_from_slice(&d[32..128]);
    cd[c::MINT..c::MINT + 32].copy_from_slice(mint.key.as_ref());
    cd[c::VAULT..c::VAULT + 32].copy_from_slice(vault.key.as_ref());
    cd[c::OPS..c::OPS + 32].copy_from_slice(ops.key.as_ref());
    cd[c::EMERG..c::EMERG + 32].copy_from_slice(emerg.key.as_ref());
    cd[c::TAX..c::TAX + 32].copy_from_slice(tax.key.as_ref());
    cd[c::VAULT_BUMP] = vbump;
    cd[c::TIERS..c::TIERS + 96].copy_from_slice(&d[128..224]);
    cd[c::FUNDED_MASK] = d[224];
    cd[c::CYCLE_MS..c::CYCLE_MS + 8].copy_from_slice(&d[225..233]);
    msg!("ZENJI|INIT|engine={}|vault={}", rdpk(&cd, c::ENGINE), vault.key);
    Ok(())
}

/// 1: buy — accounts: payer(s,w) trader(s) trader_token(w) acct(w) config(w) vault(w) ops(w) emerg(w) tax(w) token system
/// data: tier u8 (1..6) | terms[32] | identity[32] | rule_version u16
fn buy(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let trader = next_account_info(it)?;
    let trader_token = next_account_info(it)?;
    let acct = next_account_info(it)?;
    let cfg = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let ops = next_account_info(it)?;
    let emerg = next_account_info(it)?;
    let tax = next_account_info(it)?;
    let token = next_account_info(it)?;
    let system = next_account_info(it)?;
    if d.len() != 1 + 32 + 32 + 2 || !trader.is_signer || !payer.is_signer {
        return Err(ProgramError::InvalidInstructionData);
    }
    check_config(program_id, cfg)?;
    let tier = d[0];
    if !(1..=6).contains(&tier) {
        return Err(ProgramError::InvalidInstructionData);
    }
    let ti = (tier - 1) as usize;
    let identity = &d[33..65];
    let fee;
    {
        let cd = cfg.try_borrow_data()?;
        if cd[c::PAUSED] == 1 {
            return Err(Err::Paused.into());
        }
        if cd[c::FUNDED_MASK] & (1 << ti) == 0 {
            return Err(Err::TierClosed.into());
        }
        if cd[c::TIER_PAUSED + ti] == 1 {
            return Err(Err::TierSalesPaused.into());
        }
        if vault.key != &rdpk(&cd, c::VAULT)
            || ops.key != &rdpk(&cd, c::OPS)
            || emerg.key != &rdpk(&cd, c::EMERG)
            || tax.key != &rdpk(&cd, c::TAX)
        {
            return Err(Err::BadAccount.into());
        }
        fee = tier_fee(&cd, ti);
    }
    let (ak, abump) = Pubkey::find_program_address(&[b"acct", identity, &[tier]], program_id);
    if acct.key != &ak {
        return Err(Err::BadAccount.into());
    }
    if acct.lamports() == 0 {
        let rent = Rent::get()?.minimum_balance(ACCT_SIZE);
        invoke_signed(
            &system_instruction::create_account(payer.key, acct.key, rent, ACCT_SIZE as u64, program_id),
            &[payer.clone(), acct.clone(), system.clone()],
            &[&[b"acct", identity, &[tier], &[abump]]],
        )?;
    } else {
        if acct.owner != program_id {
            return Err(Err::BadAccount.into());
        }
        let s = acct.try_borrow_data()?[a::STATUS];
        if (S1..=SETTLING).contains(&s) {
            return Err(Err::AlreadyActive.into()); // C1-3
        }
    }
    // C1-2 atomic fee split 45/40/10/5
    let v = fee * 4500 / 10000;
    let o = fee * 4000 / 10000;
    let e = fee * 1000 / 10000;
    let x = fee - v - o - e;
    transfer(trader_token, vault, trader, token, v, None)?;
    transfer(trader_token, ops, trader, token, o, None)?;
    transfer(trader_token, emerg, trader, token, e, None)?;
    transfer(trader_token, tax, trader, token, x, None)?;

    let now = Clock::get()?.unix_timestamp;
    let mut ad = acct.try_borrow_mut_data()?;
    ad.fill(0);
    ad[a::STATUS] = S1;
    ad[a::TIER] = tier;
    ad[a::BUMP] = abump;
    ad[a::TRADER..a::TRADER + 32].copy_from_slice(trader.key.as_ref());
    ad[a::TRADER_TOKEN..a::TRADER_TOKEN + 32].copy_from_slice(trader_token.key.as_ref());
    ad[a::TERMS..a::TERMS + 32].copy_from_slice(&d[1..33]);
    ad[a::IDENTITY..a::IDENTITY + 32].copy_from_slice(identity);
    wr64(&mut ad, a::CREATED, now as u64);
    ad[a::RULE_VERSION..a::RULE_VERSION + 2].copy_from_slice(&d[65..67]);
    let mut cd = cfg.try_borrow_mut_data()?;
    let p = rd32(&cd, c::PURCHASES) + 1;
    wr32(&mut cd, c::PURCHASES, p);
    msg!("ZENJI|BUY|{}|tier={}|fee={}|vault={}|ops={}|emergency={}|tax={}", acct.key, tier, fee, v, o, e, x);
    Ok(())
}

/// Ensure the previous instruction is an Ed25519 precompile check of `engine` over exactly `m`.
fn verify_engine_sig(ix_sysvar: &AccountInfo, engine: &Pubkey, m: &[u8]) -> ProgramResult {
    if ix_sysvar.key != &ixs::ID {
        return Err(Err::BadAccount.into());
    }
    let cur = ixs::load_current_index_checked(ix_sysvar)?;
    if cur == 0 {
        return Err(Err::MissingSignature.into());
    }
    let ix = ixs::load_instruction_at_checked((cur - 1) as usize, ix_sysvar)?;
    if ix.program_id != ED25519_PROGRAM {
        return Err(Err::MissingSignature.into());
    }
    let x = &ix.data;
    if x.len() < 16 || x[0] != 1 {
        return Err(Err::BadSignature.into());
    }
    let u16at = |o: usize| u16::from_le_bytes([x[o], x[o + 1]]) as usize;
    let (pk_off, pk_ix, msg_off, msg_len, msg_ix, sig_ix) = (u16at(6), u16at(8), u16at(10), u16at(12), u16at(14), u16at(4));
    if pk_ix != 0xFFFF || msg_ix != 0xFFFF || sig_ix != 0xFFFF {
        return Err(Err::BadSignature.into());
    }
    if x.len() < pk_off + 32 || x.len() < msg_off + msg_len {
        return Err(Err::BadSignature.into());
    }
    if &x[pk_off..pk_off + 32] != engine.as_ref() || &x[msg_off..msg_off + msg_len] != m {
        return Err(Err::BadSignature.into());
    }
    Ok(())
}

fn free_capacity(cd: &[u8], vault_amount: u64) -> u64 {
    vault_amount
        .saturating_sub(rd64(cd, c::COMMITTED))
        .saturating_sub(rd64(cd, c::OWED))
}

fn release(cd: &mut [u8], ad: &mut [u8]) {
    let com = rd64(ad, a::COMMIT);
    let total = rd64(cd, c::COMMITTED).saturating_sub(com);
    wr64(cd, c::COMMITTED, total);
    wr64(ad, a::COMMIT, 0);
}

fn set_carry(cd: &mut [u8], ad: &mut [u8], new_carry: u64) {
    let owed = rd64(cd, c::OWED).saturating_sub(rd64(ad, a::CARRY)) + new_carry;
    wr64(cd, c::OWED, owed);
    wr64(ad, a::CARRY, new_carry);
}

/// 2: attest — accounts: payer(s) config(w) acct(w) vault_authority vault(w) trader_token(w) token instructions_sysvar
/// data: 133-byte engine message (must be the message the preceding Ed25519 instruction verified)
fn attest(program_id: &Pubkey, accounts: &[AccountInfo], m: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let _payer = next_account_info(it)?;
    let cfg = next_account_info(it)?;
    let acct = next_account_info(it)?;
    let vault_auth = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let trader_token = next_account_info(it)?;
    let token = next_account_info(it)?;
    let ix_sysvar = next_account_info(it)?;
    check_config(program_id, cfg)?;
    if acct.owner != program_id || m.len() != MSG_LEN || &m[0..6] != b"ZENJI2" {
        return Err(Err::BadMessage.into());
    }
    let engine;
    let vbump;
    {
        let cd = cfg.try_borrow_data()?;
        engine = rdpk(&cd, c::ENGINE);
        vbump = cd[c::VAULT_BUMP];
        if vault.key != &rdpk(&cd, c::VAULT) {
            return Err(Err::BadAccount.into());
        }
    }
    verify_engine_sig(ix_sysvar, &engine, m)?;

    let kind = m[6];
    let acct_in_msg = rdpk(m, 7);
    let terms = &m[39..71];
    let seq = rd32(m, 71);
    let t = rd64(m, 75);
    let amount = rd64(m, 83);
    let cycle = u16::from_le_bytes([m[91], m[92]]) as u32;
    let carry = rd64(m, 93);
    if acct_in_msg != *acct.key {
        return Err(Err::BadMessage.into());
    }
    let vault_amount = token_amount(vault)?;
    let mut cd = cfg.try_borrow_mut_data()?;
    let mut ad = acct.try_borrow_mut_data()?;
    if &ad[a::TERMS..a::TERMS + 32] != terms {
        return Err(Err::BadMessage.into());
    }
    if seq <= rd32(&ad, a::LAST_SEQ) {
        return Err(Err::StaleSequence.into());
    }
    if trader_token.key != &rdpk(&ad, a::TRADER_TOKEN) {
        return Err(Err::BadAccount.into());
    }
    wr32(&mut ad, a::LAST_SEQ, seq);
    let status = ad[a::STATUS];
    let ti = (ad[a::TIER] - 1) as usize;
    let cap = tier_cap(&cd, ti);
    let cycle_ms = rd64(&cd, c::CYCLE_MS);
    let vseeds: &[&[u8]] = &[b"vault", &[vbump]];

    match kind {
        K_S1_PASS => {
            if status != S1 {
                return Err(Err::WrongState.into());
            }
            ad[a::STATUS] = S2;
            msg!("ZENJI|STAGE1_PASS|{}|seq={}", acct.key, seq);
        }
        K_S2_PASS => {
            if status != S2 {
                return Err(Err::WrongState.into());
            }
            let p = rd32(&cd, c::PASSES) + 1;
            wr32(&mut cd, c::PASSES, p);
            let need = cap * 2;
            let head = rd32(&cd, c::Q_HEAD + ti * 4);
            let tail = rd32(&cd, c::Q_TAIL + ti * 4);
            let free = free_capacity(&cd, vault_amount);
            if head == tail && free >= need {
                let com = rd64(&cd, c::COMMITTED) + need;
                wr64(&mut cd, c::COMMITTED, com);
                wr64(&mut ad, a::COMMIT, need);
                ad[a::STATUS] = FUNDED;
                msg!("ZENJI|SLOT_OPEN|{}|commit={}|free_before={}", acct.key, need, free);
            } else {
                wr32(&mut ad, a::TICKET, tail);
                wr32(&mut cd, c::Q_TAIL + ti * 4, tail + 1);
                cd[c::TIER_PAUSED + ti] = 1;
                ad[a::STATUS] = AWAIT;
                msg!("ZENJI|QUEUED|{}|ticket={}|need={}|free={}|tier_sales_paused={}", acct.key, tail, need, free, ti + 1);
            }
        }
        K_FAIL => {
            if !(status == S1 || status == S2 || status == FUNDED) {
                return Err(Err::WrongState.into());
            }
            let f = rd32(&cd, c::FAILS) + 1;
            wr32(&mut cd, c::FAILS, f);
            if status == FUNDED && rd64(&ad, a::CARRY) > 0 {
                ad[a::STATUS] = SETTLING;
            } else {
                set_carry(&mut cd, &mut ad, 0);
                release(&mut cd, &mut ad);
                ad[a::STATUS] = FAILED;
            }
            msg!("ZENJI|FAIL|{}|seq={}|t={}", acct.key, seq, t);
        }
        K_PAYOUT | K_SKIPPED => {
            if status != FUNDED {
                return Err(Err::WrongState.into());
            }
            if cycle != rd32(&ad, a::CYCLE_NO) + 1 {
                return Err(Err::CycleOrder.into());
            }
            let last_t = rd64(&ad, a::LAST_CYCLE_T);
            if last_t != 0 && t < last_t + cycle_ms {
                return Err(Err::CycleTooSoon.into());
            }
            if kind == K_PAYOUT {
                if cd[c::PAUSED] == 1 {
                    return Err(Err::Paused.into());
                }
                if amount > cap {
                    return Err(Err::AboveCap.into());
                }
                if amount < MIN_PAYOUT {
                    return Err(Err::BelowMinimum.into());
                }
                if ad[a::PAID_CYCLES] >= LIFETIME {
                    return Err(Err::LifetimeReached.into());
                }
                let com = rd64(&ad, a::COMMIT);
                let from_commit = com.min(amount);
                let free = free_capacity(&cd, vault_amount);
                if amount - from_commit > free {
                    return Err(Err::VaultShort.into());
                }
                drop(cd);
                drop(ad);
                transfer(vault, trader_token, vault_auth, token, amount, Some(vseeds))?;
                cd = cfg.try_borrow_mut_data()?;
                ad = acct.try_borrow_mut_data()?;
                let total = rd64(&cd, c::COMMITTED) - from_commit;
                wr64(&mut cd, c::COMMITTED, total);
                wr64(&mut ad, a::COMMIT, com - from_commit);
                ad[a::PAID_CYCLES] += 1;
                let paid = rd64(&ad, a::PAID) + amount;
                wr64(&mut ad, a::PAID, paid);
                let pt = rd64(&cd, c::PAID_TOTAL) + amount;
                wr64(&mut cd, c::PAID_TOTAL, pt);
                let n = rd32(&cd, c::PAYOUTS) + 1;
                wr32(&mut cd, c::PAYOUTS, n);
                set_carry(&mut cd, &mut ad, carry);
                // re-top the commitment to 2 x cap from free capacity when possible
                let free_after = free_capacity(&cd, vault_amount - amount);
                let top = (cap * 2).saturating_sub(com - from_commit).min(free_after);
                if ad[a::PAID_CYCLES] < LIFETIME && top > 0 {
                    let c2 = rd64(&cd, c::COMMITTED) + top;
                    wr64(&mut cd, c::COMMITTED, c2);
                    let a2 = rd64(&ad, a::COMMIT) + top;
                    wr64(&mut ad, a::COMMIT, a2);
                }
                msg!("ZENJI|PAYOUT|{}|cycle={}|amount={}|carry={}|paid_cycles={}", acct.key, cycle, amount, carry, ad[a::PAID_CYCLES]);
            } else {
                set_carry(&mut cd, &mut ad, carry);
                msg!("ZENJI|PAYOUT_SKIPPED|{}|cycle={}|carry={}", acct.key, cycle, carry);
            }
            wr32(&mut ad, a::CYCLE_NO, cycle);
            wr64(&mut ad, a::LAST_CYCLE_T, t);
        }
        K_GRADUATED => {
            if status != FUNDED || ad[a::PAID_CYCLES] < LIFETIME {
                return Err(Err::WrongState.into());
            }
            set_carry(&mut cd, &mut ad, 0);
            release(&mut cd, &mut ad);
            ad[a::STATUS] = CLOSED;
            msg!("ZENJI|GRADUATED|{}", acct.key);
        }
        K_SETTLEMENT => {
            if status != SETTLING {
                return Err(Err::WrongState.into());
            }
            if cd[c::PAUSED] == 1 {
                return Err(Err::Paused.into());
            }
            if amount > cap || amount > rd64(&ad, a::CARRY) {
                return Err(Err::AboveCap.into());
            }
            if amount > 0 {
                let com = rd64(&ad, a::COMMIT);
                let free = free_capacity(&cd, vault_amount) + rd64(&ad, a::CARRY);
                if amount > com + free {
                    return Err(Err::VaultShort.into());
                }
                drop(cd);
                drop(ad);
                transfer(vault, trader_token, vault_auth, token, amount, Some(vseeds))?;
                cd = cfg.try_borrow_mut_data()?;
                ad = acct.try_borrow_mut_data()?;
                let paid = rd64(&ad, a::PAID) + amount;
                wr64(&mut ad, a::PAID, paid);
                let pt = rd64(&cd, c::PAID_TOTAL) + amount;
                wr64(&mut cd, c::PAID_TOTAL, pt);
                let n = rd32(&cd, c::PAYOUTS) + 1;
                wr32(&mut cd, c::PAYOUTS, n);
            }
            set_carry(&mut cd, &mut ad, 0);
            release(&mut cd, &mut ad);
            ad[a::STATUS] = FAILED;
            msg!("ZENJI|SETTLEMENT|{}|amount={}", acct.key, amount);
        }
        _ => return Err(Err::BadMessage.into()),
    }
    Ok(())
}

/// 3: open_from_queue (permissionless crank) — accounts: config(w) acct(w) vault
fn open_from_queue(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let cfg = next_account_info(it)?;
    let acct = next_account_info(it)?;
    let vault = next_account_info(it)?;
    check_config(program_id, cfg)?;
    if acct.owner != program_id {
        return Err(Err::BadAccount.into());
    }
    let vault_amount = token_amount(vault)?;
    let mut cd = cfg.try_borrow_mut_data()?;
    if vault.key != &rdpk(&cd, c::VAULT) {
        return Err(Err::BadAccount.into());
    }
    let mut ad = acct.try_borrow_mut_data()?;
    if ad[a::STATUS] != AWAIT {
        return Err(Err::WrongState.into());
    }
    let ti = (ad[a::TIER] - 1) as usize;
    let head = rd32(&cd, c::Q_HEAD + ti * 4);
    if rd32(&ad, a::TICKET) != head {
        return Err(Err::NotQueueHead.into());
    }
    let need = tier_cap(&cd, ti) * 2;
    let free = free_capacity(&cd, vault_amount);
    if free < need {
        return Err(Err::VaultShort.into());
    }
    let com = rd64(&cd, c::COMMITTED) + need;
    wr64(&mut cd, c::COMMITTED, com);
    wr64(&mut ad, a::COMMIT, need);
    ad[a::STATUS] = FUNDED;
    wr32(&mut cd, c::Q_HEAD + ti * 4, head + 1);
    if head + 1 == rd32(&cd, c::Q_TAIL + ti * 4) {
        cd[c::TIER_PAUSED + ti] = 0;
        msg!("ZENJI|SALES_RESUMED|tier={}", ti + 1);
    }
    msg!("ZENJI|SLOT_OPEN|{}|commit={}|from_queue=1", acct.key, need);
    Ok(())
}

/// 4: set_pause — accounts: config(w) + signer accounts. data: 1 = pause, 0 = unpause. Needs 2 of 3 signers.
fn set_pause(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let cfg = &accounts[0];
    check_config(program_id, cfg)?;
    let flag = *d.first().ok_or(ProgramError::InvalidInstructionData)?;
    let mut cd = cfg.try_borrow_mut_data()?;
    let mut seen = [false; 3];
    for acc in &accounts[1..] {
        if !acc.is_signer {
            continue;
        }
        for i in 0..3 {
            if rdpk(&cd, c::SIGNERS + i * 32) == *acc.key {
                seen[i] = true;
            }
        }
    }
    if seen.iter().filter(|x| **x).count() < 2 {
        return Err(Err::NeedTwoSigners.into());
    }
    cd[c::PAUSED] = if flag == 1 { 1 } else { 0 };
    msg!("ZENJI|{}|signers={}", if flag == 1 { "PAUSE" } else { "UNPAUSE" }, seen.iter().filter(|x| **x).count());
    Ok(())
}
