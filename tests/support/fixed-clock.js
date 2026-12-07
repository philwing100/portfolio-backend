// Fixed clock for Node-only unit specs (T-022): `new Date()` and `Date.now()` return a fixed
// time; `new Date(value)` and the static helpers behave as usual. Like AnkiDroid's MockTime /
// ts-fsrs's fixed review dates: scheduling tests must not depend on the day they run.
//
//   const restore = installFixedClock('2026-12-06T12:00:00Z');
//   try { ... } finally { restore(); }
function installFixedClock(iso) {
  const RealDate = Date;
  let now = new RealDate(iso).getTime();
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() { return now; }
  }
  globalThis.Date = FixedDate;
  const restore = () => { globalThis.Date = RealDate; };
  restore.advanceDays = (n) => { now += n * 86400000; };
  return restore;
}

/** Run fn with the clock fixed at iso; restores the real Date afterwards. */
async function atTime(iso, fn) {
  const restore = installFixedClock(iso);
  try {
    return await fn(restore);
  } finally {
    restore();
  }
}

module.exports = { installFixedClock, atTime };
