import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyTimeline, normalizeTimeline, placeByCapture, frameAt, fadeAlpha, splitClip, trimClip, moveClip,
  removeClip, setClipProps, snapTime, overlappingVideoIds, formatTimecode, nextId, timelineDuration,
} from '../editor/timeline.js';

const at = (iso) => new Date(iso);
const base = () => emptyTimeline({ fps: 30 });

test('placeByCapture keeps real sequence: earliest capture is t=0, photos last 3 s by default', () => {
  const items = [
    { mediaId: 'm1', kind: 'video', at: at('2026-12-31T10:00:00+08:00'), durationSec: 12 },
    { mediaId: 'm2', kind: 'video', at: at('2026-12-31T10:00:20+08:00'), durationSec: 8 },
    { mediaId: 'm3', kind: 'photo', at: at('2026-12-31T10:00:14+08:00') },
    { mediaId: 'm4', kind: 'photo', at: null },
  ];
  const r = placeByCapture(base(), items);
  const byMedia = Object.fromEntries(r.timeline.clips.map((c) => [c.mediaId, c]));
  assert.equal(byMedia.m1.start, 0);
  assert.equal(byMedia.m1.dur, 12);
  assert.equal(byMedia.m2.start, 20);
  assert.equal(byMedia.m3.start, 14);
  assert.equal(byMedia.m3.dur, 3);
  assert.equal(byMedia.m3.kind, 'photo');
  assert.deepEqual(r.unplaced, [{ mediaId: 'm4', reason: 'no-date' }]);
  assert.equal(r.placed, 3);
});

test('placeByCapture replaces clips of the same media and keeps others', () => {
  const tl = { ...base(), clips: [
    { id: 'c1', mediaId: 'm1', kind: 'video', start: 99, in: 0, dur: 4, muted: false },
    { id: 'c2', mediaId: 'm9', kind: 'video', start: 5, in: 0, dur: 4, muted: false },
  ] };
  const r = placeByCapture(tl, [{ mediaId: 'm1', kind: 'video', at: at('2026-01-01T00:00:00Z'), durationSec: 6 }]);
  assert.equal(r.timeline.clips.length, 2);
  assert.ok(r.timeline.clips.some((c) => c.mediaId === 'm9' && c.start === 5));
  assert.equal(r.timeline.clips.find((c) => c.mediaId === 'm1').start, 0);
});

test('placeByCapture reports a video without a length instead of placing it', () => {
  const r = placeByCapture(base(), [{ mediaId: 'm1', kind: 'video', at: at('2026-01-01T00:00:00Z'), durationSec: null }]);
  assert.equal(r.timeline.clips.length, 0);
  assert.deepEqual(r.unplaced, [{ mediaId: 'm1', reason: 'no-length' }]);
});

test('frameAt returns the source time for video and a fading photo overlay', () => {
  const tl = { ...base(), clips: [
    { id: 'c1', mediaId: 'v', kind: 'video', start: 0, in: 2, dur: 10, muted: false },
    { id: 'c2', mediaId: 'p', kind: 'photo', start: 4, in: 0, dur: 3, muted: false },
  ] };
  const f = frameAt(tl, 5);
  assert.equal(f.video.clip.id, 'c1');
  assert.equal(f.video.sourceTime, 7);
  assert.equal(f.photos.length, 1);
  assert.equal(f.photos[0].alpha, 1);
  assert.equal(frameAt(tl, 4.05).photos[0].alpha < 1, true);
  assert.equal(frameAt(tl, 7.5).photos.length, 0);
  assert.equal(frameAt(tl, 12).video, null);
});

test('the later-starting video clip wins where two video clips overlap', () => {
  const tl = { ...base(), clips: [
    { id: 'a', mediaId: 'v1', kind: 'video', start: 0, in: 0, dur: 10, muted: false },
    { id: 'b', mediaId: 'v2', kind: 'video', start: 6, in: 0, dur: 5, muted: false },
  ] };
  assert.equal(frameAt(tl, 7).video.clip.id, 'b');
  assert.deepEqual([...overlappingVideoIds(tl)].sort(), ['a', 'b']);
});

test('fadeAlpha ramps in and out and never exceeds half the duration', () => {
  assert.equal(fadeAlpha(0, 3, 0.3), 0);
  assert.equal(fadeAlpha(1.5, 3, 0.3), 1);
  assert.ok(Math.abs(fadeAlpha(0.15, 3, 0.3) - 0.5) < 1e-9);
  assert.ok(Math.abs(fadeAlpha(2.85, 3, 0.3) - 0.5) < 1e-9);
  assert.equal(fadeAlpha(0.3, 0.6, 9), 1, 'a short clip fades over half its length, so the middle is fully visible');
  assert.ok(Math.abs(fadeAlpha(0.5, 0.6, 9) - 1 / 3) < 1e-9);
});

test('splitClip makes two clips whose source times line up', () => {
  const tl = { ...base(), clips: [{ id: 'c1', mediaId: 'v', kind: 'video', start: 10, in: 4, dur: 6, muted: false }] };
  const r = splitClip(tl, 'c1', 12);
  assert.equal(r.clips.length, 2);
  const [left, right] = r.clips;
  assert.equal(left.start, 10);
  assert.equal(left.dur, 2);
  assert.equal(right.start, 12);
  assert.equal(right.in, 6);
  assert.equal(right.dur, 4);
  assert.notEqual(left.id, right.id);
  assert.equal(splitClip(tl, 'c1', 10.05), tl, 'too close to an edge is ignored');
});

test('trimClip clamps to the source file and to the minimum length', () => {
  const tl = { ...base(), clips: [{ id: 'c1', mediaId: 'v', kind: 'video', start: 5, in: 2, dur: 4, muted: false }] };
  const endOver = trimClip(tl, 'c1', 'end', 50, 10);
  assert.equal(endOver.clips[0].dur, 8, 'cannot run past the source (in 2 + 8 = 10)');
  const startBack = trimClip(tl, 'c1', 'start', 0, 10);
  assert.equal(startBack.clips[0].start, 3, 'cannot reveal footage before the source start');
  assert.equal(startBack.clips[0].in, 0);
  const tooShort = trimClip(tl, 'c1', 'end', 5, 10);
  assert.ok(tooShort.clips[0].dur >= 0.1);
});

test('moveClip never goes before zero and rounds to a frame', () => {
  const tl = { ...base(), clips: [{ id: 'c1', mediaId: 'v', kind: 'video', start: 5, in: 0, dur: 4, muted: false }] };
  assert.equal(moveClip(tl, 'c1', -3).clips[0].start, 0);
  assert.equal(moveClip(tl, 'c1', 2.51).clips[0].start, Math.round(2.51 * 30) / 30);
});

test('setClipProps changes photo position and scale, and ignores video-only keys on photos', () => {
  const tl = { ...base(), clips: [
    { id: 'p', mediaId: 'x', kind: 'photo', start: 0, in: 0, dur: 3, muted: false },
    { id: 'v', mediaId: 'y', kind: 'video', start: 0, in: 0, dur: 3, muted: false },
  ] };
  const a = setClipProps(tl, 'p', { pos: 'top', scale: 2, muted: true });
  assert.equal(a.clips[0].pos, 'top');
  assert.equal(a.clips[0].scale, 1);
  assert.equal(a.clips[0].muted, false);
  assert.equal(setClipProps(tl, 'v', { muted: true }).clips[1].muted, true);
});

test('removeClip and nextId', () => {
  const tl = { ...base(), clips: [{ id: 'c3', mediaId: 'v', kind: 'video', start: 0, in: 0, dur: 1, muted: false }] };
  assert.equal(removeClip(tl, 'c3').clips.length, 0);
  assert.equal(nextId(tl.clips), 'c4');
  assert.equal(nextId([]), 'c1');
});

test('snapTime snaps to zero, the playhead and clip edges only when close', () => {
  const tl = { ...base(), clips: [{ id: 'c1', mediaId: 'v', kind: 'video', start: 4, in: 0, dur: 2, muted: false }] };
  assert.equal(snapTime(0.1, tl), 0);
  assert.equal(snapTime(5.95, tl), 6);
  assert.equal(snapTime(5.5, tl), 5.5);
  assert.equal(snapTime(2.02, tl, { playhead: 2 }), 2);
});

test('normalizeTimeline repairs junk, drops duplicates and bad positions', () => {
  assert.deepEqual(normalizeTimeline(null).clips, []);
  const t = normalizeTimeline({
    fps: 30,
    photo: { dur: 'x', pos: 'sideways' },
    clips: [
      { id: 'c1', mediaId: 'm1', kind: 'photo', start: 2, pos: 'sideways' },
      { id: 'c1', mediaId: 'm1', kind: 'photo', start: 9 },
      { id: 'c2', kind: 'video' },
      { id: 'c3', mediaId: 'm2', kind: 'video', start: 1, dur: 4, in: 1, muted: true },
    ],
    capture: { m1: { kind: 'photo', at: 'not a date' }, m2: { kind: 'video', at: '2026-12-31T02:00:00Z', durationSec: 4 } },
  });
  assert.equal(t.clips.length, 2);
  const photo = t.clips.find((c) => c.id === 'c1');
  const video = t.clips.find((c) => c.id === 'c3');
  assert.equal(photo.start, 2, 'first copy of a duplicate id wins');
  assert.equal(photo.pos, undefined, 'unknown position is dropped');
  assert.equal(t.photo.pos, 'center');
  assert.equal(t.photo.dur, 3);
  assert.equal(video.muted, true);
  assert.deepEqual(t.clips.map((c) => c.id), ['c3', 'c1'], 'clips are kept in start order');
  assert.equal(t.capture.m1.at, null);
  assert.equal(t.capture.m2.durationSec, 4);
});

test('timelineDuration and formatTimecode', () => {
  const tl = { ...base(), clips: [{ id: 'c1', mediaId: 'v', kind: 'video', start: 3, in: 0, dur: 4, muted: false }] };
  assert.equal(timelineDuration(tl), 7);
  assert.equal(formatTimecode(0, 30), '00:00:00');
  assert.equal(formatTimecode(65.5, 30), '01:05:15');
  assert.equal(formatTimecode(0.999, 30), '00:00:29');
});
