// T-022: computeSM2 (routes/flashcards.js) as a table, on a fixed clock. Node only: no server
// requests. Golden sequences in the style of ts-fsrs / supermemo: a list of grades from a new card
// and the expected { interval, repetitions, ease } after each one.
const path = require('path');
const Module = require('module');
const { test, expect } = require('@playwright/test');
const { atTime } = require('./support/fixed-clock');

// Load the route module with the in-memory database (it must never open a real connection).
function loadComputeSM2() {
  const realDbPath = require.resolve(path.join(__dirname, '..', 'databaseConnection', 'database.js'));
  if (!require.cache[realDbPath]) {
    require.cache[realDbPath] = {
      id: realDbPath, filename: realDbPath, loaded: true, exports: require('./support/mock-db'),
      children: [], paths: Module._nodeModulePaths(path.dirname(realDbPath)),
    };
  }
  return require('../routes/flashcards').computeSM2;
}
const computeSM2 = loadComputeSM2();

const TODAY = '2026-12-06';
const NOON = `${TODAY}T12:00:00Z`; // same calendar day in every timezone from UTC-11 to UTC+11
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const NEW_CARD = { ease_factor: 2.5, interval_days: 0, repetitions: 0 };

/** Apply grades from `start` the way the review route does (stored ease is the rounded one). */
function run(grades, start = NEW_CARD) {
  let s = { ...start };
  return grades.map((g) => {
    s = computeSM2(g, s.ease_factor, s.interval_days, s.repetitions);
    return s;
  });
}

test.describe('computeSM2', () => {
  test('first review of a new card, every grade', async () => {
    const cases = [
      // grade, ease, interval, repetitions
      [5, 2.6, 1, 1],
      [4, 2.5, 1, 1],
      [3, 2.36, 1, 1],
      [2, 2.5, 1, 0], // 0–2 fail: repetitions reset, interval 1, ease unchanged
      [1, 2.5, 1, 0],
      [0, 2.5, 1, 0],
    ];
    await atTime(NOON, () => {
      for (const [grade, ease, interval, reps] of cases) {
        expect(computeSM2(grade, 2.5, 0, 0), `grade ${grade}`).toEqual({
          ease_factor: ease, interval_days: interval, repetitions: reps, due_date: addDays(TODAY, interval),
        });
      }
    });
  });

  test('golden sequences from a new card', async () => {
    const sequences = [
      // name, grades, expected [interval, repetitions, ease] after each grade
      ['Good x5', [4, 4, 4, 4, 4], [[1, 1, 2.5], [6, 2, 2.5], [15, 3, 2.5], [38, 4, 2.5], [95, 5, 2.5]]],
      ['lapse and relearn', [4, 4, 4, 1, 4, 4, 4], [[1, 1, 2.5], [6, 2, 2.5], [15, 3, 2.5], [1, 0, 2.5], [1, 1, 2.5], [6, 2, 2.5], [15, 3, 2.5]]],
      ['every fail grade resets', [5, 5, 0, 5, 2, 5], [[1, 1, 2.6], [6, 2, 2.7], [1, 0, 2.7], [1, 1, 2.8], [1, 0, 2.8], [1, 1, 2.9]]],
    ];
    await atTime(NOON, () => {
      for (const [name, grades, expected] of sequences) {
        const got = run(grades).map((s) => [s.interval_days, s.repetitions, s.ease_factor]);
        expect(got, name).toEqual(expected);
      }
    });
  });

  test('ease never drops below 1.3 (Hard over and over)', async () => {
    await atTime(NOON, () => {
      const states = run(Array(10).fill(3));
      expect(states.map((s) => s.ease_factor)).toEqual([2.36, 2.22, 2.08, 1.94, 1.8, 1.66, 1.52, 1.38, 1.3, 1.3]);
      expect(states.map((s) => s.interval_days)).toEqual([1, 6, 12, 23, 41, 68, 103, 142, 185, 241]);
      expect(Math.min(...states.map((s) => s.ease_factor))).toBe(1.3);
    });
  });

  test('due date = today + interval, on the server clock', async () => {
    await atTime(NOON, () => {
      const s = computeSM2(4, 2.5, 15, 3); // 15 * 2.5 = 37.5 -> 38
      expect(s.interval_days).toBe(38);
      expect(s.due_date).toBe(addDays(TODAY, 38));
    });
    // Across a month and a year boundary
    await atTime('2026-12-31T12:00:00Z', () => {
      expect(computeSM2(4, 2.5, 1, 1).due_date).toBe('2027-01-06');
    });
  });

  test('does not depend on anything but its arguments', async () => {
    await atTime(NOON, () => {
      const a = computeSM2(5, 2.5, 6, 2);
      const b = computeSM2(5, 2.5, 6, 2);
      expect(a).toEqual(b);
    });
  });

  // BUG (T-022): for Hard/Easy from the third review on, the backend multiplies the interval by the
  // ease *after* this review's change (round(I * EF')), while the frontend fallback (src/anki.js
  // reviewCard) and the SM-2 reference (supermemo, I(n) = I(n-1) * EF, then update EF) use the ease
  // *before* it. Logged-in and logged-out reviews of the same card therefore get different
  // intervals (Easy x4: backend 1, 6, 17, 49 days; frontend/SM-2 1, 6, 16, 45). Which side to
  // change is an owner decision; this test expects the reference behaviour.
  test.fixme('Easy/Hard intervals use the ease before the review (matches src/anki.js and SM-2)', async () => {
    await atTime(NOON, () => {
      expect(run([5, 5, 5, 5]).map((s) => s.interval_days)).toEqual([1, 6, 16, 45]);
      expect(run([3, 3, 3]).map((s) => s.interval_days)).toEqual([1, 6, 13]); // round(6 * 2.22)
    });
  });
});
