// Polaroid recap (template 1 of polaroid-reel/polaroid_reel.py), browser port of the timing, schedule and motion maths.
// No DOM, no canvas: the renderer draws from the values returned here. Defaults match Settings in polaroid_reel.py.
//
// The random draws use a seeded PRNG (mulberry32), not Python's Mersenne Twister, so a given seed gives a different
// layout from the desktop script. The properties are the same (no slot reused too soon, fit to the requested length).

export const SLOTS = [
  [0.17, 0.24], // top-left
  [0.85, 0.23], // top-right
  [0.45, 0.80], // bottom-centre
  [0.83, 0.76], // bottom-right
  [0.15, 0.76], // bottom-left
  [0.57, 0.17], // top-centre
];

export const PAPER = [246, 245, 240];

export function defaultSettings(overrides = {}) {
  return {
    width: 1920, height: 1080, fps: 30,
    interval: 1.2,   // seconds between card entrances
    hold: 3.0,       // seconds a card rests on screen
    enter: 1.1,      // seconds to float in
    exit: 1.0,       // seconds to float out
    intro: 2.0,      // background alone before the first card
    outro: 1.5,      // background alone after the last card
    fade: 0.8,       // fade from / to black
    cardScale: 1.0,
    grain: 6.0,
    kenBurns: 0.04,  // slow background push-in (fraction)
    seed: 7,
    ...overrides,
  };
}

export const life = (s) => s.enter + s.hold + s.exit;

// Python's round(): halves go to the even neighbour (round(2.5) == 2).
export function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// Seeded PRNG (mulberry32). Returns a function giving floats in [0, 1).
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function evenlyPick(items, k) {
  if (k >= items.length) return items.slice();
  if (k <= 1) return items.slice(0, 1);
  const out = [];
  for (let i = 0; i < k; i++) out.push(items[pyRound((i * (items.length - 1)) / (k - 1))]);
  return out;
}

// easing
export const easeOutBack = (x, s = 0.8) => {
  const c3 = s + 1;
  return 1 + c3 * (x - 1) ** 3 + s * (x - 1) ** 2;
};
export const easeOutCubic = (x) => 1 - (1 - x) ** 3;
export const easeInCubic = (x) => x ** 3;
export const smoothstep = (x) => {
  const c = Math.min(Math.max(x, 0), 1);
  return c * c * (3 - 2 * c);
};

// Adjusts interval and hold so n photos fit in `duration` seconds. Returns { settings, count }.
// Same three steps as fit_timing in polaroid_reel.py; the input settings object is not modified.
export function fitTiming(n, settings, duration) {
  const s = { ...settings };
  if (!duration || n === 0) return { settings: s, count: n };
  const lanes = SLOTS.length - 1; // most cards on screen at once
  const minHold = 1.2;
  const span = duration - s.intro - s.outro; // first entrance to last exit
  if (n === 1) {
    s.hold = Math.max(minHold, span - s.enter - s.exit);
    return { settings: s, count: n };
  }
  // 1) keep the requested hold, spread entrances to fill the time
  s.interval = (span - life(s)) / (n - 1);
  if (life(s) < s.interval * 3) {
    // sparse: let cards linger so about three share the screen (hold capped at 8 s)
    s.interval = span / (n - 1 + 3);
    s.hold = Math.min(8.0, Math.max(s.hold, s.interval * 3 - s.enter - s.exit));
    s.interval = (span - life(s)) / (n - 1);
  }
  if (life(s) <= s.interval * lanes) return { settings: s, count: n };
  // 2) too crowded: shorten the hold so cards never pile into the same slot
  s.interval = span / (n - 1 + lanes);
  s.hold = s.interval * lanes - s.enter - s.exit;
  if (s.hold >= minHold) return { settings: s, count: n };
  // 3) still too crowded: shortest hold, and use fewer photos
  s.hold = minHold;
  const minInterval = life(s) / lanes;
  let count = Math.max(1, Math.min(n, Math.floor((span - life(s)) / minInterval) + 1));
  if (count > 1) s.interval = (span - life(s)) / (count - 1);
  return { settings: s, count };
}

export function totalDuration(n, s) {
  if (n === 0) return s.intro + s.outro;
  return s.intro + (n - 1) * s.interval + life(s) + s.outro;
}

// Places each photo in a resting slot. Returns placements in photo order.
export function buildSchedule(count, s) {
  const rng = seededRandom(s.seed);
  const uniform = (a, b) => a + (b - a) * rng();
  const choice = (arr) => arr[Math.floor(rng() * arr.length)];
  const freeAt = SLOTS.map(() => -1e9);
  const lastUsed = SLOTS.map(() => -1e9);
  const out = [];
  let prevSlot = -1;
  const cx = s.width / 2, cy = s.height / 2;
  const k = s.height / 1080;
  for (let i = 0; i < count; i++) {
    const t = s.intro + i * s.interval;
    let free = SLOTS.map((_, idx) => idx).filter((idx) => freeAt[idx] <= t && idx !== prevSlot);
    if (free.length === 0) {
      free = [SLOTS.map((_, idx) => idx).reduce((best, idx) => (freeAt[idx] < freeAt[best] ? idx : best), 0)];
    }
    // least recently used, random tie-break (keys drawn once each, in slot order, as in the Python)
    const keyed = free.map((idx) => ({ idx, lu: lastUsed[idx], r: rng() }));
    keyed.sort((a, b) => (a.lu - b.lu) || (a.r - b.r));
    const order = keyed.map((x) => x.idx);
    const slot = order.length === 1 ? order[0] : choice(order.slice(0, 2));
    freeAt[slot] = t + life(s);
    lastUsed[slot] = t;
    prevSlot = slot;

    const [fx, fy] = SLOTS[slot];
    const x = (fx + uniform(-0.025, 0.025)) * s.width;
    const y = (fy + uniform(-0.03, 0.03)) * s.height;
    const sign = fx < 0.5 ? -1 : 1;
    const rot = sign * uniform(2.5, 8.0) * (rng() > 0.25 ? 1 : -1);
    const dx = x - cx, dy = y - cy;
    const norm = Math.hypot(dx, dy) || 1;
    const direction = [dx / norm, dy / norm];
    const drift = [uniform(-14, 14) * k, uniform(-10, 10) * k];
    const rotIn = choice([-1, 1]) * uniform(8, 16);
    const rotOut = choice([-1, 1]) * uniform(6, 12);
    const bobPhase = uniform(0, 2 * Math.PI);
    out.push({ index: i, start: t, slot, x, y, rot, rotIn, rotOut, drift, bobPhase, direction });
  }
  return out;
}

// Distance along d from (x, y) until a circle of `radius` is fully outside the frame.
export function offscreenDistance(x, y, d, s, radius) {
  const [dx, dy] = d;
  const ts = [];
  if (dx > 1e-6) ts.push((s.width + radius - x) / dx);
  if (dx < -1e-6) ts.push((-radius - x) / dx);
  if (dy > 1e-6) ts.push((s.height + radius - y) / dy);
  if (dy < -1e-6) ts.push((-radius - y) / dy);
  return ts.length ? Math.min(...ts) : radius * 2;
}

// Card pose at global time t: { x, y, angle, lift } (lift 0..1), or null when the card is not on screen.
// spriteW/spriteH are the card sprite size in pixels.
export function cardState(pl, spriteW, spriteH, t, s) {
  const lt = t - pl.start;
  if (lt < 0 || lt > life(s)) return null;
  const radius = Math.hypot(spriteW, spriteH) / 2;
  const travel = offscreenDistance(pl.x, pl.y, pl.direction, s, radius);
  const [dx, dy] = pl.direction;
  const k = s.height / 1080;

  const rest = (tt) => {
    const hp = Math.min(Math.max(tt / Math.max(s.hold, 1e-6), 0), 1);
    const bob = Math.sin((2 * Math.PI * tt) / 3.2 + pl.bobPhase);
    return {
      x: pl.x + pl.drift[0] * hp,
      y: pl.y + pl.drift[1] * hp + 3.5 * k * bob,
      angle: pl.rot + 0.5 * Math.sin((2 * Math.PI * tt) / 4.1 + pl.bobPhase),
    };
  };

  if (lt < s.enter) {
    const p = lt / s.enter;
    const e = easeOutBack(p);
    const r = rest(0);
    return {
      x: r.x + dx * travel * (1 - e),
      y: r.y + dy * travel * (1 - e),
      angle: r.angle + pl.rotIn * (1 - easeOutCubic(p)),
      lift: 1 - easeOutCubic(p),
    };
  }
  if (lt < s.enter + s.hold) {
    const r = rest(lt - s.enter);
    return { x: r.x, y: r.y, angle: r.angle, lift: 0 };
  }
  const p = (lt - s.enter - s.hold) / s.exit;
  const e = easeInCubic(p);
  const r = rest(s.hold);
  return {
    x: r.x + dx * travel * e,
    y: r.y + dy * travel * e,
    angle: r.angle + pl.rotOut * e,
    lift: smoothstep(p * 2.5),
  };
}
