import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SLOTS, defaultSettings, life, pyRound, evenlyPick, easeOutBack, easeOutCubic, easeInCubic, smoothstep,
  fitTiming, totalDuration, buildSchedule, cardState,
} from '../core/polaroid.js';

// Mirrors polaroid-reel/tests/test_polaroid_reel.py (the same properties, not the same random draws).

test('easing endpoints: 0 at start, 1 at end', () => {
  for (const f of [easeOutBack, easeOutCubic, easeInCubic, smoothstep]) {
    assert.ok(Math.abs(f(0)) < 1e-9, `${f.name} at 0`);
    assert.ok(Math.abs(f(1) - 1) < 1e-9, `${f.name} at 1`);
  }
});

test('pyRound rounds halves to the even neighbour, like Python round()', () => {
  assert.equal(pyRound(2.5), 2);
  assert.equal(pyRound(3.5), 4);
  assert.equal(pyRound(2.4), 2);
  assert.equal(pyRound(2.6), 3);
});

test('evenlyPick spreads picks across the list, first and last included', () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  assert.deepEqual(evenlyPick(items, 3), [0, 4, 9]); // round(4.5) == 4 in Python
  assert.deepEqual(evenlyPick(items, 20), items);
  assert.deepEqual(evenlyPick(items, 1), [0]);
});

test('schedule never double-books a slot', () => {
  const s = defaultSettings();
  const sched = buildSchedule(60, s);
  for (const a of sched) {
    for (const b of sched) {
      if (a !== b && a.slot === b.slot && a.start < b.start) {
        assert.ok(b.start >= a.start + life(s) - 1e-9, `slot ${a.slot}: ${a.index} and ${b.index}`);
      }
    }
  }
});

test('schedule: one placement per photo, inside the frame, never in the same slot twice in a row', () => {
  const s = defaultSettings();
  const sched = buildSchedule(40, s);
  assert.equal(sched.length, 40);
  for (let i = 1; i < sched.length; i++) assert.notEqual(sched[i].slot, sched[i - 1].slot);
  for (const p of sched) {
    assert.ok(p.slot >= 0 && p.slot < SLOTS.length);
    assert.ok(Math.abs(Math.hypot(...p.direction) - 1) < 1e-9);
  }
});

test('schedule is repeatable for the same seed', () => {
  const a = buildSchedule(15, defaultSettings({ seed: 3 }));
  const b = buildSchedule(15, defaultSettings({ seed: 3 }));
  assert.deepEqual(a, b);
});

test('fitTiming hits the requested duration and subsamples when too many photos', () => {
  const base = defaultSettings();
  let { settings: s, count: n } = fitTiming(30, base, 60);
  assert.equal(n, 30);
  assert.ok(Math.abs(totalDuration(n, s) - 60) < 0.01);

  ({ settings: s, count: n } = fitTiming(500, base, 60));
  assert.ok(n < 500);
  assert.ok(totalDuration(n, s) <= 60.01);
  assert.ok(life(s) <= s.interval * (SLOTS.length - 1) + 1e-6);
});

test('fitTiming does not change the settings it was given', () => {
  const base = defaultSettings();
  fitTiming(30, base, 60);
  assert.deepEqual(base, defaultSettings());
});

test('card pose: off screen before start, at rest mid-hold, and at its start point', () => {
  const s = defaultSettings();
  const [pl] = buildSchedule(1, s);
  assert.equal(cardState(pl, 400, 500, pl.start - 0.1, s), null);

  const mid = cardState(pl, 400, 500, pl.start + s.enter + s.hold / 2, s);
  assert.ok(Math.abs(mid.x - pl.x) < 30 && Math.abs(mid.y - pl.y) < 30);
  assert.equal(mid.lift, 0);

  const first = cardState(pl, 400, 500, pl.start, s);
  const inFrame = first.x >= 0 && first.x <= s.width && first.y >= 0 && first.y <= s.height;
  assert.ok(!inFrame || Math.abs(first.x - pl.x) > 200);
  assert.equal(cardState(pl, 400, 500, pl.start + life(s) + 0.001, s), null);
});
