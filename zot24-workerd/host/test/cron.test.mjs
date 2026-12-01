import assert from 'node:assert/strict';
import test from 'node:test';
import { Scheduler, matches, next, parse } from '../lib/cron.mjs';

const at = (iso) => Date.parse(iso);

test('every minute matches every minute', () => {
  const c = parse('* * * * *');
  assert.ok(matches(c, at('2026-12-01T01:52:00Z')));
  assert.ok(matches(c, at('2026-12-01T01:52:59.999Z')));
  assert.equal(next(c, at('2026-12-01T01:52:30Z')), at('2026-12-01T01:53:00Z'));
});

test('steps, ranges, lists and names', () => {
  const c = parse('*/15 9-17 * jan,DEC *');
  assert.ok(matches(c, at('2026-12-01T09:45:00Z')));
  assert.ok(!matches(c, at('2026-12-01T09:46:00Z')));
  assert.ok(!matches(c, at('2026-12-01T18:00:00Z')));
  assert.ok(!matches(c, at('2026-11-30T10:00:00Z')));
  assert.equal(next(parse('0 3 * * *'), at('2026-12-01T03:00:00Z')), at('2026-12-02T03:00:00Z'));
});

test('weekdays count from Sunday = 1, as on Cloudflare', () => {
  // 2026-12-06 is a Sunday, 2026-12-11 a Friday.
  const c = parse('0 12 * * 1-5');
  assert.ok(matches(c, at('2026-12-06T12:00:00Z')), 'Sunday is 1');
  assert.ok(matches(c, at('2026-12-10T12:00:00Z')), 'Thursday is 5');
  assert.ok(!matches(c, at('2026-12-11T12:00:00Z')), 'Friday is 6');
  assert.ok(matches(parse('0 12 * * MON-FRI'), at('2026-12-11T12:00:00Z')));
});

test('both day fields restricted: either matches', () => {
  const c = parse('0 0 1 * 2'); // the 1st, or any Monday
  assert.ok(matches(c, at('2026-12-01T00:00:00Z')));
  assert.ok(matches(c, at('2026-12-07T00:00:00Z')));
  assert.ok(!matches(c, at('2026-12-08T00:00:00Z')));
});

test('L, W and # in the day fields', () => {
  assert.ok(matches(parse('0 0 L * *'), at('2026-02-28T00:00:00Z')));
  assert.ok(matches(parse('0 0 * * 6#2'), at('2026-12-11T00:00:00Z')), 'second Friday');
  assert.ok(!matches(parse('0 0 * * 6#2'), at('2026-12-04T00:00:00Z')));
});

test('bad expressions are refused with the reason', () => {
  for (const [expr, why] of [
    ['* * * *', /4 fields/],
    ['60 * * * *', /outside 0-59/],
    ['* * * * 0', /outside 1-7/],
    ['5-1 * * * *', /descending/],
    ['*,5 * * * *', /\* inside a list/],
    ['*/0 * * * *', /bad step/],
    ['0 0 30 2 *', /never matches/],
    ['@hourly', /fields/],
  ]) {
    assert.throws(() => parse(expr), why, expr);
  }
});

// A scheduler whose runs finish when the test says.
function harness(names = ['a']) {
  const records = [];
  const pending = [];
  let clock = at('2026-12-01T10:00:00Z');
  const s = new Scheduler({
    workers: () => names.map((name) => ({ name, crons: [parse('* * * * *')] })),
    run: (name, cron, time) => new Promise((resolve) => pending.push({ name, cron, time, resolve })),
    record: (name, entry) => records.push({ name, ...entry }),
    now: () => clock,
  });
  return { s, records, pending, tick: (ms) => (clock += ms), get clock() { return clock; } };
}

test('a Worker never overlaps itself: a due run while one is in progress is skipped', async () => {
  const h = harness();
  const first = h.s.fire(h.clock);
  assert.equal(h.pending.length, 1);
  assert.ok(h.s.isRunning('a'));

  h.tick(60_000);
  assert.deepEqual(h.s.fire(h.clock), []);
  assert.equal(h.pending.length, 1, 'no second run started');
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].outcome, 'skipped');
  assert.equal(h.records[0].scheduledTime, at('2026-12-01T10:01:00Z'));

  h.tick(5_000);
  h.pending[0].resolve({ outcome: 'ok' });
  await Promise.all(first);
  assert.equal(h.records[1].outcome, 'ok');
  assert.equal(h.records[1].scheduledTime, at('2026-12-01T10:00:00Z'));
  assert.equal(h.records[1].durationMs, 65_000);
  assert.ok(!h.s.isRunning('a'));

  h.tick(55_000);
  const third = h.s.fire(h.clock);
  assert.equal(h.pending.length, 2, 'runs again once the last one finished');
  h.pending[1].resolve({ outcome: 'exception' });
  await Promise.all(third);
  assert.equal(h.records.at(-1).outcome, 'exception');
});

test('one Worker in progress does not hold back another', async () => {
  const h = harness(['a', 'b']);
  h.s.fire(h.clock);
  h.pending.find((p) => p.name === 'b').resolve({ outcome: 'ok' });
  await new Promise((r) => setImmediate(r));
  h.tick(60_000);
  h.s.fire(h.clock);
  assert.deepEqual(h.records.map((r) => `${r.name}:${r.outcome}`), ['b:ok', 'a:skipped']);
  assert.equal(h.pending.filter((p) => p.name === 'b').length, 2);
  for (const p of h.pending) p.resolve({ outcome: 'ok' });
});

test('crons of one Worker in the same minute run one after another', async () => {
  const order = [];
  const s = new Scheduler({
    workers: () => [{ name: 'a', crons: [parse('* * * * *'), parse('*/5 * * * *')] }],
    run: async (name, cron) => {
      order.push(`start ${cron}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${cron}`);
      return { outcome: 'ok' };
    },
    record: () => {},
  });
  await Promise.all(s.fire(at('2026-12-01T10:05:00Z')));
  assert.deepEqual(order, ['start * * * * *', 'end * * * * *', 'start */5 * * * *', 'end */5 * * * *']);
});

test('a run that never returns times out and frees the Worker', async () => {
  const records = [];
  const s = new Scheduler({
    workers: () => [{ name: 'a', crons: [parse('* * * * *')] }],
    run: () => new Promise(() => {}),
    record: (name, e) => records.push(e),
    timeoutMs: 20,
  });
  await Promise.all(s.fire(Date.now()));
  assert.equal(records[0].outcome, 'timeout');
  assert.ok(!s.isRunning('a'));
});

test('a run that throws is recorded as an error', async () => {
  const records = [];
  const s = new Scheduler({
    workers: () => [{ name: 'a', crons: [parse('* * * * *')] }],
    run: async () => {
      throw new Error('socket gone');
    },
    record: (name, e) => records.push(e),
  });
  await Promise.all(s.fire(Date.now()));
  assert.equal(records[0].outcome, 'error');
  assert.equal(records[0].error, 'socket gone');
});
