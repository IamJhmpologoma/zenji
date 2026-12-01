import { Transaction } from '@solana/web3.js';
import { conn, keys, PROGRAM_ID, MINT, ata, vaultAuth, decodeAcct, decodeConfig, configPda, ixOpenFromQueue, sendTx, send, errText } from './_lib.js';
// Permissionless queue crank: opens funded slots for queue heads when the vault has free capacity.
export default async function handler(req, res) {
  try {
    const c = conn(), pid = PROGRAM_ID(), sp = keys.sponsor(), vault = ata(vaultAuth(pid), MINT());
    const cfg = decodeConfig((await c.getAccountInfo(configPda(pid))).data);
    const list = await c.getProgramAccounts(pid, { filters: [{ dataSize: 192 }, { memcmp: { offset: 0, bytes: '4' } }] }); // status byte 3 = "4" in base58
    const out = [];
    for (const { pubkey, account } of list) {
      const a = decodeAcct(account.data); if (a.status !== 'AWAIT_SLOT' || a.ticket !== cfg.queueHead[a.tier - 1]) continue;
      try { out.push({ acct: pubkey.toBase58(), opened: await sendTx(c, new Transaction().add(ixOpenFromQueue({ pid, acct: pubkey, vault })), [sp]) }); }
      catch (e) { out.push({ acct: pubkey.toBase58(), error: errText(e) }); }
    }
    send(res, 200, { queued: list.length, results: out });
  } catch (e) { send(res, 500, { error: errText(e) }); }
}
