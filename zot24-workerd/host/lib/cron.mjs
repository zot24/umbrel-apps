// Cron triggers: Cloudflare's dialect, and a scheduler that fires them.
//
// parse(), next() and matches() are ported from workerd's own cron module
// (src/workerd/server/cron.js in workerd 1.20261127.1, Copyright (c) 2026
// Cloudflare, Inc., Apache-2.0), so an expression fires here at the minutes
// it fires on Cloudflare. In that dialect, in UTC: weekdays are 1 to 7 from
// Sunday, so `1-5` is Sunday to Thursday, where Vixie cron reads Monday to
// Friday; `L`, `W` and `#` work in the day fields; with both day fields
// restricted, a day matches when either does. A descending range, `*` inside
// a list, and an expression that never matches are refused.

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const LOOKAHEAD_DAYS = 146_097;

const field = (name, min, max, names = []) => ({ name, min, max, names });
const MINUTE = field('minute', 0, 59);
const HOUR = field('hour', 0, 23);
const DAY_OF_MONTH = field('day of month', 1, 31);
const MONTH = field('month', 1, 12, ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']);
const DAY_OF_WEEK = field('day of week', 1, 7, ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

const digits = (text) => (/^\d+$/.test(text) ? Number(text) : undefined);
const weekend = (weekday) => weekday === 0 || weekday === 6;

function value(text, f) {
  const name = f.names.indexOf(text.toLowerCase());
  const v = name >= 0 ? f.min + name : digits(text);
  if (v === undefined) throw new Error(`${f.name} field has ${text}`);
  if (v < f.min || v > f.max) throw new Error(`${f.name} field has ${v} outside ${f.min}-${f.max}`);
  return v;
}

function list(text, f) {
  const set = new Set();
  const items = text.split(',');
  for (const item of items) {
    if (item === '*' && items.length > 1) throw new Error(`${f.name} field has * inside a list`);
    const [spec, stepText, extra] = item.split('/');
    const step = stepText === undefined ? 1 : digits(stepText);
    if (extra !== undefined || !(step >= 1 && step <= f.max - f.min)) throw new Error(`${f.name} field has a bad step in ${item}`);
    let [first, last] = [f.min, f.max];
    if (spec !== '*') {
      const [from, to, more] = spec.split('-');
      if (more !== undefined) throw new Error(`${f.name} field has ${spec}`);
      first = value(from, f);
      last = to !== undefined ? value(to, f) : stepText ? f.max : first;
    }
    if (first > last) throw new Error(`${f.name} field has a descending range in ${item}`);
    for (let v = first; v <= last; v += step) set.add(v);
  }
  return set;
}

// Day predicates take (day of month, weekday with Sunday 0, last day of the month).
function dayOfMonth(text) {
  if (text === '*') return null;
  if (text === 'L') return (d, w, last) => d === last;
  if (text === 'LW') return (d, w, last) => (!weekend(w) && d === last) || (w === 5 && last - d < 3);
  const offset = /^L-(\d+)(W?)$/.exec(text);
  if (offset !== null) {
    const n = Number(offset[1]);
    if (n < 1 || n > 30) throw new Error(`day of month field has ${text}`);
    if (offset[2] === '') return (d, w, last) => d + n === last;
    return (d, w, last) =>
      last - n >= 1 &&
      ((!weekend(w) && d + n === last) ||
        (w === 1 && d + n === last + 1) ||
        (w === 1 && d === 3 && last - n === 1) ||
        (w === 5 && d + n + 1 === last));
  }
  if (text.endsWith('W')) {
    const t = value(text.slice(0, -1), DAY_OF_MONTH);
    return (d, w, last) =>
      t <= last &&
      ((!weekend(w) && d === t) ||
        (w === 1 && d - 1 === t) ||
        (w === 1 && d === 3 && t === 1) ||
        (w === 5 && d + 1 === t) ||
        (w === 5 && d + 2 === t && t === last));
  }
  const days = list(text, DAY_OF_MONTH);
  return (d) => days.has(d);
}

// A bare `L` is Saturday, as Cloudflare reads it.
function dayOfWeek(text) {
  if (text === '*') return null;
  if (text === 'L') return (d, w) => w === 6;
  if (text.endsWith('L')) {
    const want = value(text.slice(0, -1), DAY_OF_WEEK) - 1;
    return (d, w, last) => w === want && d + 7 > last;
  }
  if (text.includes('#')) {
    const [day, nth, more] = text.split('#');
    const want = value(day, DAY_OF_WEEK) - 1;
    const n = digits(nth);
    if (more !== undefined || !(n >= 1 && n <= 5)) throw new Error(`day of week field has ${text}`);
    return (d, w) => w === want && Math.floor((d - 1) / 7) + 1 === n;
  }
  const days = list(text, DAY_OF_WEEK);
  return (d, w) => days.has(w + 1);
}

export function parse(expression) {
  const text = String(expression).trim();
  try {
    const f = text.split(/\s+/);
    if (f.length !== 5) throw new Error(`${f.length} fields, not 5`);
    const cron = {
      text,
      minute: list(f[0], MINUTE),
      hour: list(f[1], HOUR),
      dom: dayOfMonth(f[2]),
      month: list(f[3], MONTH),
      dow: dayOfWeek(f[4]),
    };
    if (next(cron, 0) === null) throw new Error('it never matches');
    return cron;
  } catch (e) {
    throw new Error(`cron trigger "${text}": ${e.message}`);
  }
}

function dayMatches(c, day) {
  const date = new Date(day * DAY_MS);
  const [y, m] = [date.getUTCFullYear(), date.getUTCMonth()];
  if (!c.month.has(m + 1)) return false;
  const args = [date.getUTCDate(), date.getUTCDay(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate()];
  if (c.dom && c.dow) return c.dom(...args) || c.dow(...args);
  return (c.dom ?? c.dow)?.(...args) ?? true;
}

const timeMatches = (c, t) => c.hour.has(Math.floor(t / 60)) && c.minute.has(t % 60);

// Whether the cron fires in the minute that holds `at` (ms since the epoch).
export function matches(c, at) {
  const minute = Math.floor(at / MINUTE_MS);
  return dayMatches(c, Math.floor(minute / 1440)) && timeMatches(c, minute % 1440);
}

// The first minute strictly after `after` in which the cron fires, or null.
export function next(c, after) {
  const start = Math.floor(after / MINUTE_MS) + 1;
  let day = Math.floor(start / 1440);
  for (let t = start % 1440, end = day + LOOKAHEAD_DAYS; day < end; day++) {
    if (dayMatches(c, day)) {
      for (; t < 1440; t++) if (timeMatches(c, t)) return (day * 1440 + t) * MINUTE_MS;
    }
    t = 0;
  }
  return null;
}

// Fires each Worker's crons at the top of every minute, in UTC.
//
// A Worker never overlaps itself: while one of its runs is in progress, an
// occurrence that comes due is recorded as skipped, not queued. Crons of one
// Worker that fall in the same minute run one after another. Nothing is
// retried and missed minutes are not made up, as on Cloudflare.
//
// `workers()` returns [{ name, crons: [parsed] }]. `run(name, cron, time)`
// resolves to { outcome } ('ok', 'exception', ...). `record(name, entry)`
// receives one entry per occurrence.
export class Scheduler {
  #running = new Set();
  #timer = null;

  constructor({ workers, run, record, now = Date.now, timeoutMs = 15 * MINUTE_MS }) {
    Object.assign(this, { workers, run, record, now, timeoutMs });
  }

  isRunning(name) {
    return this.#running.has(name);
  }

  // Starts every run that is due in the minute holding `time`. Returns the
  // promises of the runs it started, for tests.
  fire(time) {
    const minute = Math.floor(time / MINUTE_MS) * MINUTE_MS;
    const started = [];
    for (const w of this.workers()) {
      const due = w.crons.filter((c) => matches(c, minute));
      if (due.length === 0) continue;
      if (this.#running.has(w.name)) {
        for (const c of due) {
          this.record(w.name, { cron: c.text, scheduledTime: minute, startedAt: this.now(), durationMs: 0, outcome: 'skipped', error: 'the previous run was still in progress' });
        }
        continue;
      }
      this.#running.add(w.name);
      started.push(this.#runAll(w.name, due, minute).finally(() => this.#running.delete(w.name)));
    }
    return started;
  }

  async #runAll(name, crons, minute) {
    for (const c of crons) {
      const startedAt = this.now();
      let outcome;
      let error;
      try {
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ outcome: 'timeout' }), this.timeoutMs);
        });
        ({ outcome, error } = await Promise.race([this.run(name, c.text, minute), timeout]).finally(() => clearTimeout(timer)));
        if (outcome === 'timeout') error = `still running after ${Math.round(this.timeoutMs / 1000)} s`;
      } catch (e) {
        outcome = 'error';
        error = e.message;
      }
      this.record(name, { cron: c.text, scheduledTime: minute, startedAt, durationMs: this.now() - startedAt, outcome, ...(error ? { error } : {}) });
    }
  }

  start() {
    const arm = () => {
      const now = this.now();
      // A little past the minute, so the timer never lands just before it.
      this.#timer = setTimeout(() => {
        this.fire(this.now());
        arm();
      }, MINUTE_MS - (now % MINUTE_MS) + 20);
    };
    arm();
  }

  stop() {
    clearTimeout(this.#timer);
  }
}
