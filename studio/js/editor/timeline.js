// Timeline model for the Advanced editor: clips on a video track (BTS footage) and a photo track (overlays),
// placement by capture time, and what is showing at any moment. Pure functions only (no DOM, no storage),
// so the same rules run in the browser and in the Node tests.

export const TIMELINE_VERSION = 1;
export const MIN_CLIP_SEC = 0.1;
export const PHOTO_DEFAULTS = { dur: 3, pos: 'center', scale: 0.7, fade: 0.3 };
export const PHOTO_POSITIONS = ['center', 'top', 'bottom'];

const num = (v, d) => (Number.isFinite(v) ? v : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundTo = (t, fps) => Math.round(t * fps) / fps;

export function emptyTimeline({ fps = 30, aspect = '9:16' } = {}) {
  return { v: TIMELINE_VERSION, fps, aspect, photo: { ...PHOTO_DEFAULTS }, clips: [], capture: {} };
}

// Accepts whatever is on disk and returns a safe timeline (bad or partial data never throws).
export function normalizeTimeline(raw, opts = {}) {
  const base = emptyTimeline(opts);
  if (!raw || typeof raw !== 'object') return base;
  const fps = Number.isFinite(raw.fps) && raw.fps > 0 && raw.fps <= 120 ? raw.fps : base.fps;
  const photo = { ...PHOTO_DEFAULTS, ...(raw.photo && typeof raw.photo === 'object' ? raw.photo : {}) };
  photo.dur = clamp(num(photo.dur, PHOTO_DEFAULTS.dur), MIN_CLIP_SEC, 60);
  photo.scale = clamp(num(photo.scale, PHOTO_DEFAULTS.scale), 0.2, 1);
  photo.fade = clamp(num(photo.fade, PHOTO_DEFAULTS.fade), 0, 2);
  if (!PHOTO_POSITIONS.includes(photo.pos)) photo.pos = PHOTO_DEFAULTS.pos;
  const seen = new Set();
  const clips = [];
  for (const c of Array.isArray(raw.clips) ? raw.clips : []) {
    if (!c || typeof c !== 'object' || !c.id || !c.mediaId) continue;
    const id = String(c.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = c.kind === 'photo' ? 'photo' : 'video';
    clips.push({
      id, mediaId: String(c.mediaId), kind,
      start: Math.max(0, num(c.start, 0)),
      in: kind === 'video' ? Math.max(0, num(c.in, 0)) : 0,
      dur: Math.max(MIN_CLIP_SEC, num(c.dur, kind === 'photo' ? photo.dur : 1)),
      muted: kind === 'video' ? !!c.muted : false,
      pos: PHOTO_POSITIONS.includes(c.pos) ? c.pos : undefined,
      scale: Number.isFinite(c.scale) ? clamp(c.scale, 0.2, 1) : undefined,
    });
  }
  const capture = {};
  if (raw.capture && typeof raw.capture === 'object') {
    for (const [k, v] of Object.entries(raw.capture)) {
      if (!v || typeof v !== 'object') continue;
      capture[k] = {
        kind: v.kind === 'photo' ? 'photo' : v.kind === 'video' ? 'video' : 'other',
        at: typeof v.at === 'string' && !Number.isNaN(Date.parse(v.at)) ? v.at : null,
        durationSec: Number.isFinite(v.durationSec) && v.durationSec > 0 ? v.durationSec : null,
      };
    }
  }
  return { v: TIMELINE_VERSION, fps, aspect: typeof raw.aspect === 'string' ? raw.aspect : base.aspect, photo, clips: sortClips(clips), capture };
}

export const clipEnd = (c) => c.start + c.dur;
export const findClip = (tl, id) => tl.clips.find((c) => c.id === id) || null;
export const sortClips = (clips) => [...clips].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id, undefined, { numeric: true }));
export const timelineDuration = (tl) => tl.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);

export function nextId(clips) {
  let max = 0;
  for (const c of clips) {
    const n = Number(String(c.id).replace(/\D/g, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `c${max + 1}`;
}

// items: [{ mediaId, kind: 'video'|'photo', at: Date|null, durationSec }]
// Places every item that has a capture time at (capture - earliest capture), so real gaps and sequence are kept.
// Clips already on the timeline for these media are replaced. Items without a time are returned as unplaced.
export function placeByCapture(tl, items) {
  const dated = items.filter((i) => i.at instanceof Date && !Number.isNaN(i.at.getTime()));
  const unplaced = items
    .filter((i) => !dated.includes(i))
    .map((i) => ({ mediaId: i.mediaId, reason: 'no-date' }));
  if (!dated.length) return { timeline: tl, placed: 0, unplaced };
  const base = Math.min(...dated.map((i) => i.at.getTime()));
  const touched = new Set(items.map((i) => i.mediaId));
  let clips = tl.clips.filter((c) => !touched.has(c.mediaId));
  let placed = 0;
  for (const i of dated) {
    const start = roundTo((i.at.getTime() - base) / 1000, tl.fps);
    if (i.kind === 'photo') {
      clips = [...clips, { id: nextId(clips), mediaId: i.mediaId, kind: 'photo', start, in: 0, dur: tl.photo.dur, muted: false }];
      placed++;
    } else if (i.durationSec > 0) {
      clips = [...clips, { id: nextId(clips), mediaId: i.mediaId, kind: 'video', start, in: 0, dur: roundTo(i.durationSec, tl.fps), muted: false }];
      placed++;
    } else {
      unplaced.push({ mediaId: i.mediaId, reason: 'no-length' });
    }
  }
  return { timeline: { ...tl, clips: sortClips(clips) }, placed, unplaced };
}

// Opacity of a photo overlay across its life: fades in and out over `fade` seconds (never longer than half of it).
export function fadeAlpha(local, dur, fade) {
  const f = Math.max(0.0001, Math.min(fade, dur / 2));
  return clamp(Math.min(local / f, (dur - local) / f), 0, 1);
}

// What is on screen at timeline time t: the topmost (latest-starting) video clip and every photo overlay.
export function frameAt(tl, t) {
  let video = null;
  const photos = [];
  for (const c of tl.clips) {
    if (t < c.start || t >= clipEnd(c)) continue;
    if (c.kind === 'photo') photos.push({ clip: c, alpha: fadeAlpha(t - c.start, c.dur, tl.photo.fade) });
    else if (!video || c.start >= video.clip.start) video = { clip: c, sourceTime: c.in + (t - c.start) };
  }
  return { video, photos };
}

// Ids of video clips that overlap another video clip (the preview shows the later one; the UI flags them).
export function overlappingVideoIds(tl) {
  const vids = tl.clips.filter((c) => c.kind === 'video');
  const out = new Set();
  for (let i = 0; i < vids.length; i++) {
    for (let j = i + 1; j < vids.length; j++) {
      if (vids[i].start < clipEnd(vids[j]) && vids[j].start < clipEnd(vids[i])) { out.add(vids[i].id); out.add(vids[j].id); }
    }
  }
  return out;
}

export function splitClip(tl, id, t) {
  const c = findClip(tl, id);
  if (!c || c.kind !== 'video') return tl;
  const at = roundTo(t, tl.fps);
  if (at <= c.start + MIN_CLIP_SEC || at >= clipEnd(c) - MIN_CLIP_SEC) return tl;
  const left = { ...c, dur: roundTo(at - c.start, tl.fps) };
  const others = tl.clips.map((x) => (x.id === id ? left : x));
  const right = { ...c, id: nextId(others), start: at, in: roundTo(c.in + (at - c.start), tl.fps), dur: roundTo(clipEnd(c) - at, tl.fps) };
  return { ...tl, clips: sortClips([...others, right]) };
}

export function removeClip(tl, id) {
  return { ...tl, clips: tl.clips.filter((c) => c.id !== id) };
}

export function moveClip(tl, id, newStart) {
  return { ...tl, clips: sortClips(tl.clips.map((c) => (c.id === id ? { ...c, start: Math.max(0, roundTo(newStart, tl.fps)) } : c))) };
}

// edge: 'start' | 'end'. srcDur (video only, optional) stops an end trim past the end of the source file.
export function trimClip(tl, id, edge, t, srcDur) {
  const c = findClip(tl, id);
  if (!c) return tl;
  const fps = tl.fps;
  const end = clipEnd(c);
  let next;
  if (edge === 'start') {
    const lo = c.kind === 'video' ? Math.max(0, c.start - c.in) : 0;
    const s = clamp(roundTo(t, fps), lo, end - MIN_CLIP_SEC);
    next = { ...c, start: s, in: c.kind === 'video' ? c.in + (s - c.start) : 0, dur: roundTo(end - s, fps) };
  } else {
    const hi = c.kind === 'video' && srcDur > 0 ? c.start + (srcDur - c.in) : Infinity;
    const e = clamp(roundTo(t, fps), c.start + MIN_CLIP_SEC, hi);
    next = { ...c, dur: roundTo(e - c.start, fps) };
  }
  return { ...tl, clips: sortClips(tl.clips.map((x) => (x.id === id ? next : x))) };
}

export function setClipProps(tl, id, patch) {
  const c = findClip(tl, id);
  if (!c) return tl;
  const next = { ...c };
  if (c.kind === 'video' && 'muted' in patch) next.muted = !!patch.muted;
  if (c.kind === 'photo') {
    if ('pos' in patch && PHOTO_POSITIONS.includes(patch.pos)) next.pos = patch.pos;
    if ('scale' in patch && Number.isFinite(patch.scale)) next.scale = clamp(patch.scale, 0.2, 1);
    if ('dur' in patch && Number.isFinite(patch.dur)) next.dur = clamp(roundTo(patch.dur, tl.fps), MIN_CLIP_SEC, 60);
  }
  return { ...tl, clips: tl.clips.map((x) => (x.id === id ? next : x)) };
}

// Snaps t to 0, the playhead and every clip edge within `threshold` seconds.
export function snapTime(t, tl, { threshold = 0.15, playhead = null } = {}) {
  const points = [0];
  if (playhead !== null) points.push(playhead);
  for (const c of tl.clips) points.push(c.start, clipEnd(c));
  let best = t, bestD = threshold;
  for (const p of points) {
    const d = Math.abs(p - t);
    if (d <= bestD) { best = p; bestD = d; }
  }
  return best;
}

export function formatTimecode(sec, fps = 30) {
  const total = Math.max(0, sec);
  const whole = Math.floor(total);
  const frames = Math.min(Math.round((total - whole) * fps), Math.round(fps) - 1);
  const mm = String(Math.floor(whole / 60)).padStart(2, '0');
  const ss = String(whole % 60).padStart(2, '0');
  return `${mm}:${ss}:${String(frames).padStart(2, '0')}`;
}
