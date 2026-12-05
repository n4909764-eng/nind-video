// Unit checks for referral.ts (no network, no db file). Run: npx tsx tools/test-referral.ts
import assert from 'assert';
import {
  applyReferral, ensureRefCode, backfillRefCodes, consumeReward, availableRewards, noteSignals, canonicalEmail,
  isDisposableEmail, attributableIp, normalizeRefCode, publicReferral, referralStats, MAX_REWARDS_PER_DAY, RefDb,
} from './../referral';

let n = 0;
const ok = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name); };
const mk = (db: RefDb, id: string, email: string) => { const u: any = { user_id: id, email }; db.users[id] = u; ensureRefCode(db, u); return u; };
const dev = (s: string) => `device-${s}`.padEnd(20, 'x');

ok('codes are stable, unique, normalised', () => {
  const db: RefDb = { users: {} };
  const a = mk(db, 'a', 'a@example.invalid'); const b = mk(db, 'b', 'b@example.invalid');
  assert(a.ref_code && b.ref_code && a.ref_code !== b.ref_code);
  const c = a.ref_code; assert.equal(ensureRefCode(db, a), c);
  assert.equal(normalizeRefCode(` ${c.toLowerCase()} `), c);
  assert.equal(normalizeRefCode('bad code!'), undefined);
  db.users.z = { user_id: 'z', email: 'z@example.invalid' };
  assert.equal(backfillRefCodes(db), 1);
});
ok('new account through a valid link rewards the inviter once', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid'); const nu = mk(db, 'nu', 'new@example.invalid');
  const r = applyReferral(db, nu, inv.ref_code, { ip: '203.0.113.5', device: dev('1') });
  assert.equal(r.status, 'rewarded'); assert.equal(availableRewards(inv), 1); assert.equal(nu.referred_by, 'inv');
  const p = publicReferral(db, inv); assert.equal(p.invited, 1); assert.equal(p.price, 12.99);
});
ok('no code / unknown code gives nothing', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid'); const nu = mk(db, 'nu', 'new@example.invalid');
  assert.equal(applyReferral(db, nu, undefined, {}).status, 'none');
  assert.equal(applyReferral(db, nu, 'ZZZZZZZZ', {}).reason, 'bad_code');
  assert.equal(availableRewards(inv), 0);
});
ok('self referral and alias e-mails are blocked', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'jo.hn@gmail.com');
  assert.equal(applyReferral(db, inv, inv.ref_code, {}).reason, 'self');
  const alias = mk(db, 'al', 'john+x@googlemail.com');
  assert.equal(applyReferral(db, alias, inv.ref_code, {}).reason, 'same_email');
  assert.equal(canonicalEmail('J.o.h.n+tag@GoogleMail.com'), 'john@gmail.com');
  assert.equal(availableRewards(inv), 0);
});
ok('same IP or device as the inviter is blocked', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid'); noteSignals(db, inv, { ip: '198.51.100.7', device: dev('inv') });
  assert.equal(applyReferral(db, mk(db, 'n1', 'n1@example.invalid'), inv.ref_code, { ip: '198.51.100.7' }).reason, 'same_ip_as_inviter');
  assert.equal(applyReferral(db, mk(db, 'n2', 'n2@example.invalid'), inv.ref_code, { ip: '198.51.100.9', device: dev('inv') }).reason, 'same_device_as_inviter');
  assert.equal(availableRewards(inv), 0);
});
ok('loopback / private addresses are not used as evidence', () => {
  assert.equal(attributableIp('127.0.0.1'), undefined); assert.equal(attributableIp('::ffff:10.1.2.3'), undefined);
  assert.equal(attributableIp('203.0.113.9'), '203.0.113.9');
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid'); noteSignals(db, inv, { ip: '127.0.0.1' });
  assert.equal(applyReferral(db, mk(db, 'n', 'n@example.invalid'), inv.ref_code, { ip: '127.0.0.1', device: dev('n') }).status, 'rewarded');
});
ok('disposable domains and duplicate accounts are blocked', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid');
  assert(isDisposableEmail('x@mailinator.com'));
  assert.equal(applyReferral(db, mk(db, 'd', 'x@mailinator.com'), inv.ref_code, {}).reason, 'disposable');
  mk(db, 'old', 'dup@example.invalid');
  assert.equal(applyReferral(db, mk(db, 'dup2', 'DUP+2@example.invalid'), inv.ref_code, {}).reason, 'duplicate_email');
  assert.equal(availableRewards(inv), 0);
});
ok('the same IP / device cannot farm several invitees', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid');
  assert.equal(applyReferral(db, mk(db, 'a', 'a@example.invalid'), inv.ref_code, { ip: '203.0.113.20', device: dev('a') }).status, 'rewarded');
  assert.equal(applyReferral(db, mk(db, 'b', 'b@example.invalid'), inv.ref_code, { ip: '203.0.113.20', device: dev('b') }).reason, 'duplicate_ip');
  assert.equal(applyReferral(db, mk(db, 'c', 'c@example.invalid'), inv.ref_code, { ip: '203.0.113.21', device: dev('a') }).reason, 'duplicate_device');
  assert.equal(availableRewards(inv), 1);
});
ok('per-inviter daily rate limit', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid');
  for (let i = 0; i < MAX_REWARDS_PER_DAY; i++)
    assert.equal(applyReferral(db, mk(db, `u${i}`, `u${i}@example.invalid`), inv.ref_code, { ip: `203.0.113.${50 + i}`, device: dev(`u${i}`) }).status, 'rewarded');
  assert.equal(applyReferral(db, mk(db, 'late', 'late@example.invalid'), inv.ref_code, { ip: '203.0.113.99', device: dev('late') }).reason, 'rate_limited');
  assert.equal(availableRewards(inv), MAX_REWARDS_PER_DAY);
});
ok('consume: one per paid intro, idempotent by key, never below zero', () => {
  const u: any = { user_id: 'u', email: 'u@example.invalid', ref_rewards_earned: 2 };
  assert.equal(consumeReward(u, 'mem_1'), 'consumed'); assert.equal(availableRewards(u), 1);
  assert.equal(consumeReward(u, 'mem_1'), 'already'); assert.equal(availableRewards(u), 1);
  assert.equal(consumeReward(u, 'mem_2'), 'consumed'); assert.equal(consumeReward(u, 'mem_3'), 'none_available');
  assert.equal(availableRewards(u), 0);
});
ok('admin stats are counts only', () => {
  const db: RefDb = { users: {} };
  const inv = mk(db, 'inv', 'inv@example.invalid');
  applyReferral(db, mk(db, 'a', 'a@example.invalid'), inv.ref_code, { ip: '203.0.113.30', device: dev('s1') });
  applyReferral(db, mk(db, 'b', 'x@mailinator.com'), inv.ref_code, {});
  consumeReward(inv, 'mem_1');
  const s: any = referralStats(db);
  assert.equal(s.signups_rewarded, 1); assert.equal(s.signups_rejected, 1); assert.equal(s.rewards_issued, 1); assert.equal(s.rewards_used, 1);
  const txt = JSON.stringify(s);
  assert(!txt.includes('example.invalid') && !txt.includes('203.0.113') && !/ip_hash|device_hash/.test(txt));
});
console.log(`\n${n} checks passed`);
