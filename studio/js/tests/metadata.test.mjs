import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExifDateTime, photoTakenAt, mp4CreatedAt, readCaptureInfo } from '../store/metadata.js';

const ascii = s => [...s].map(c => c.charCodeAt(0));

function concat(...parts) {
  const list = parts.map(p => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of list) { out.set(p, at); at += p.length; }
  return out;
}

function exifJpeg({ le = true, date = '2026:12:31 18:04:09', subsec = null } = {}) {
  const u16 = v => (le ? [v & 255, v >> 8 & 255] : [v >> 8 & 255, v & 255]);
  const u32 = v => (le
    ? [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255]
    : [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255]);
  const entries = [[0x9003, date]];
  if (subsec !== null) entries.push([0x9291, subsec]);
  const exifOff = 8 + 2 + 12 + 4;
  let dataAt = exifOff + 2 + 12 * entries.length + 4;

  const tiff = [];
  tiff.push(...(le ? [0x49, 0x49] : [0x4D, 0x4D]), ...u16(0x2A), ...u32(8));
  tiff.push(...u16(1), ...u16(0x8769), ...u16(4), ...u32(1), ...u32(exifOff), ...u32(0));
  tiff.push(...u16(entries.length));
  const blobs = [];
  for (const [tag, str] of entries) {
    const data = [...ascii(str), 0];
    let field;
    if (data.length <= 4) {
      field = [data[0] || 0, data[1] || 0, data[2] || 0, data[3] || 0];
    } else {
      field = u32(dataAt);
      blobs.push(...data);
      dataAt += data.length;
    }
    tiff.push(...u16(tag), ...u16(2), ...u32(data.length), ...field);
  }
  tiff.push(...u32(0), ...blobs);

  const payload = [...ascii('Exif'), 0, 0, ...tiff];
  const segLen = payload.length + 2;
  const jpeg = [0xFF, 0xD8, 0xFF, 0xE1, segLen >> 8 & 255, segLen & 255, ...payload, 0xFF, 0xDA, 0x00, 0x02];
  return new File([new Uint8Array(jpeg)], 'x.jpg', { type: 'image/jpeg' });
}

function u32be(v) {
  return [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255];
}

function u64be(n) {
  const hi = Math.floor(n / 4294967296);
  const lo = n % 4294967296;
  return [...u32be(hi), ...u32be(lo)];
}

function box(type, payload) {
  const size = 8 + payload.length;
  return [...u32be(size), ...ascii(type), ...payload];
}

function mvhd({ version = 0, creation = 0, timescale = 600, duration = 0 }) {
  const zeros = new Array(80).fill(0);
  const payload = version === 0
    ? [0, 0, 0, 0, ...u32be(creation), ...u32be(0), ...u32be(timescale), ...u32be(duration), ...zeros]
    : [1, 0, 0, 0, ...u64be(creation), ...u64be(0), ...u32be(timescale), ...u64be(duration), ...zeros];
  return box('mvhd', payload);
}

const ftyp = box('ftyp', [...ascii('isom'), ...u32be(0x200), ...ascii('isom')]);
const EPOCH_1904 = Date.UTC(1904, 0, 1);
const secs1904 = ms => Math.round((ms - EPOCH_1904) / 1000);

test('parseExifDateTime handles valid values, subseconds and rejects bad dates', () => {
  const d = parseExifDateTime('2026:12:31 18:04:09');
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 11);
  assert.equal(d.getDate(), 31);
  assert.equal(d.getHours(), 18);
  assert.equal(d.getMinutes(), 4);
  assert.equal(d.getSeconds(), 9);
  assert.equal(d.getMilliseconds(), 0);
  assert.equal(parseExifDateTime('2026:12:31 18:04:09', '37').getMilliseconds(), 370);
  assert.equal(parseExifDateTime('2026:12:31 18:04:09', '5').getMilliseconds(), 500);
  assert.equal(parseExifDateTime('2026:12:31 18:04:09', '1234').getMilliseconds(), 123);
  assert.equal(parseExifDateTime('0000:00:00 00:00:00'), null);
  assert.equal(parseExifDateTime('2026:02:30 10:00:00'), null);
  assert.equal(parseExifDateTime(''), null);
  assert.equal(parseExifDateTime('2026:13:01 10:00:00'), null);
  assert.equal(parseExifDateTime('2026:12:31 24:00:00'), null);
});

test('photoTakenAt reads little-endian EXIF DateTimeOriginal', async () => {
  const r = await photoTakenAt(exifJpeg({ le: true }));
  assert.equal(r.source, 'exif');
  assert.ok(r.at instanceof Date);
  assert.equal(r.at.getFullYear(), 2026);
  assert.equal(r.at.getMonth(), 11);
  assert.equal(r.at.getDate(), 31);
  assert.equal(r.at.getHours(), 18);
  assert.equal(r.at.getMinutes(), 4);
  assert.equal(r.at.getSeconds(), 9);
  assert.equal(r.at.getMilliseconds(), 0);
});

test('photoTakenAt reads big-endian EXIF and SubSecTimeOriginal', async () => {
  const r = await photoTakenAt(exifJpeg({ le: false, date: '2026:12:31 18:04:09', subsec: '37' }));
  assert.equal(r.source, 'exif');
  assert.equal(r.at.getFullYear(), 2026);
  assert.equal(r.at.getMonth(), 11);
  assert.equal(r.at.getDate(), 31);
  assert.equal(r.at.getHours(), 18);
  assert.equal(r.at.getSeconds(), 9);
  assert.equal(r.at.getMilliseconds(), 370);
});

test('photoTakenAt returns nulls for JPEG without EXIF and for non-JPEG', async () => {
  const plain = new File([new Uint8Array([0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x02])], 'plain.jpg', { type: 'image/jpeg' });
  assert.deepEqual(await photoTakenAt(plain), { at: null, source: null });
  const png = new File([new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4])], 'x.png', { type: 'image/png' });
  assert.deepEqual(await photoTakenAt(png), { at: null, source: null });
  const empty = new File([], 'empty.jpg', { type: 'image/jpeg' });
  assert.deepEqual(await photoTakenAt(empty), { at: null, source: null });
});

test('mp4CreatedAt reads mvhd v0', async () => {
  const when = Date.UTC(2026, 11, 31, 10, 0, 0);
  const creation = secs1904(when);
  const moov = box('moov', mvhd({ version: 0, creation, timescale: 600, duration: 3000 }));
  const file = new File([new Uint8Array([...ftyp, ...moov])], 'clip.mp4', { type: 'video/mp4' });
  const r = await mp4CreatedAt(file);
  assert.equal(r.at.getTime(), Date.UTC(1904, 0, 1) + creation * 1000);
  assert.equal(r.at.toISOString(), '2026-12-31T10:00:00.000Z');
  assert.equal(r.durationSec, 5);
});

test('mp4CreatedAt reads mvhd v1 after a large mdat box', async () => {
  const when = Date.UTC(2026, 11, 31, 10, 0, 0);
  const creation = secs1904(when);
  const mdat = concat(new Uint8Array([...u32be(8 + 100000), ...ascii('mdat')]), new Uint8Array(100000));
  const moov = box('moov', mvhd({ version: 1, creation, timescale: 1000, duration: 12345 }));
  const file = new File([concat(new Uint8Array(ftyp), mdat, new Uint8Array(moov))], 'clip.mov', { type: 'video/quicktime' });
  const r = await mp4CreatedAt(file);
  assert.equal(r.at.getTime(), Date.UTC(1904, 0, 1) + creation * 1000);
  assert.equal(r.durationSec, 12.345);
});

test('mp4CreatedAt rejects creation_time 0 and bogus years', async () => {
  const zero = new File([new Uint8Array([...ftyp, ...box('moov', mvhd({ creation: 0, timescale: 600, duration: 600 }))])], 'z.mp4', { type: 'video/mp4' });
  const r0 = await mp4CreatedAt(zero);
  assert.equal(r0.at, null);
  assert.equal(r0.durationSec, 1);
  const bogus = secs1904(Date.UTC(1970, 0, 1));
  const old = new File([new Uint8Array([...ftyp, ...box('moov', mvhd({ creation: bogus }))])], 'old.mp4', { type: 'video/mp4' });
  assert.equal((await mp4CreatedAt(old)).at, null);
  const junk = new File([new Uint8Array([1, 2, 3])], 'junk.mp4', { type: 'video/mp4' });
  assert.deepEqual(await mp4CreatedAt(junk), { at: null, durationSec: null });
});

test('readCaptureInfo dispatches on type/extension', async () => {
  const jpg = await readCaptureInfo(exifJpeg());
  assert.equal(jpg.kind, 'photo');
  assert.equal(jpg.source, 'exif');
  assert.equal(jpg.durationSec, null);
  assert.equal(jpg.at.getFullYear(), 2026);

  const creation = secs1904(Date.UTC(2026, 11, 31, 10, 0, 0));
  const mp4 = new File([new Uint8Array([...ftyp, ...box('moov', mvhd({ creation, timescale: 1000, duration: 2500 }))])], 'clip.mp4', { type: '' });
  const v = await readCaptureInfo(mp4);
  assert.equal(v.kind, 'video');
  assert.equal(v.source, 'mp4');
  assert.equal(v.durationSec, 2.5);
  assert.equal(v.at.toISOString(), '2026-12-31T10:00:00.000Z');

  const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  assert.deepEqual(await readCaptureInfo(txt), { kind: 'other', at: null, durationSec: null, source: null });
});
