// Capture date/time from photo (JPEG EXIF) and video (MP4/MOV) files.
// Zero-dependency ES module; reads only small slices and never throws.

const JPEG_SCAN = 262144;
const MOOV_MAX = 64 * 1024 * 1024;
const MP4_EPOCH = Date.UTC(1904, 0, 1);
const NONE_PHOTO = { at: null, source: null };
const NONE_VIDEO = { at: null, durationSec: null };

function subsecMs(subsec) {
  const digits = typeof subsec === 'string' ? subsec.replace(/\D/g, '').slice(0, 3) : '';
  return Number((digits + '000').slice(0, 3));
}

export function parseExifDateTime(text, subsec) {
  if (typeof text !== 'string') return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(text.replace(/\0/g, '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y === 0 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const date = new Date(y, mo - 1, d, h, mi, s, subsecMs(subsec));
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d ||
      date.getHours() !== h || date.getMinutes() !== mi || date.getSeconds() !== s) return null;
  return date;
}

function ascii(bytes, start, count) {
  let out = '';
  for (let i = 0; i < count && start + i < bytes.length; i++) {
    const c = bytes[start + i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

function parseTiff(bytes, base, end) {
  const len = end - base;
  if (len < 8) return null;
  const le = bytes[base] === 0x49 && bytes[base + 1] === 0x49;
  const be = bytes[base] === 0x4D && bytes[base + 1] === 0x4D;
  if (!le && !be) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + base, len);
  const u16 = o => { if (o < 0 || o + 2 > len) throw new RangeError('u16'); return dv.getUint16(o, le); };
  const u32 = o => { if (o < 0 || o + 4 > len) throw new RangeError('u32'); return dv.getUint32(o, le); };
  if (u16(2) !== 0x2A) return null;

  const readIfd = off => {
    const n = u16(off);
    if (n > 512 || off + 2 + n * 12 > len) throw new RangeError('ifd');
    const map = new Map();
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      map.set(u16(e), { type: u16(e + 2), count: u32(e + 4), field: e + 8 });
    }
    return map;
  };
  const readAscii = (ifd, tag) => {
    const e = ifd && ifd.get(tag);
    if (!e || e.type !== 2 || e.count < 1 || e.count > 256) return '';
    const start = e.count <= 4 ? e.field : u32(e.field);
    if (start < 0 || start + e.count > len) return '';
    return ascii(bytes, base + start, e.count);
  };
  const readLong = (ifd, tag) => {
    const e = ifd && ifd.get(tag);
    return e && e.type === 4 && e.count === 1 ? u32(e.field) : null;
  };

  const ifd0 = readIfd(u32(4));
  const ptr = readLong(ifd0, 0x8769);
  const exif = ptr !== null ? readIfd(ptr) : null;
  for (const [ifd, other, dtTag, subTag] of [
    [exif, ifd0, 0x9003, 0x9291],
    [exif, ifd0, 0x9004, 0x9292],
    [ifd0, exif, 0x0132, 0x9290],
  ]) {
    const text = readAscii(ifd, dtTag);
    if (!text) continue;
    const sub = readAscii(ifd, subTag) || readAscii(other, subTag);
    const at = parseExifDateTime(text, sub);
    if (at) return at;
  }
  return null;
}

export async function photoTakenAt(file) {
  try {
    if (!file || typeof file.slice !== 'function') return { ...NONE_PHOTO };
    const bytes = new Uint8Array(await file.slice(0, JPEG_SCAN).arrayBuffer());
    const len = bytes.length;
    if (len < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return { ...NONE_PHOTO };
    let off = 2;
    while (off + 1 < len) {
      if (bytes[off] !== 0xFF) break;
      let m = off + 1;
      while (m < len && bytes[m] === 0xFF) m++;
      if (m >= len) break;
      const marker = bytes[m];
      if (marker === 0xDA || marker === 0xD9) break;
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { off = m + 1; continue; }
      if (m + 2 >= len) break;
      const segLen = (bytes[m + 1] << 8) | bytes[m + 2];
      const end = m + 1 + segLen;
      if (segLen < 2 || end > len) break;
      const start = m + 3;
      if (marker === 0xE1 && end - start >= 6 && bytes[start] === 0x45 && bytes[start + 1] === 0x78 &&
          bytes[start + 2] === 0x69 && bytes[start + 3] === 0x66 && bytes[start + 4] === 0 && bytes[start + 5] === 0) {
        const at = parseTiff(bytes, start + 6, end);
        return at ? { at, source: 'exif' } : { ...NONE_PHOTO };
      }
      off = end;
    }
    return { ...NONE_PHOTO };
  } catch {
    return { ...NONE_PHOTO };
  }
}

function fourcc(dv, off) {
  return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
}

function boxHeader(dv, len, off) {
  if (off + 8 > len) return null;
  let size = dv.getUint32(off);
  let header = 8;
  if (size === 1) {
    if (off + 16 > len) return null;
    size = dv.getUint32(off + 8) * 4294967296 + dv.getUint32(off + 12);
    header = 16;
  }
  return { type: fourcc(dv, off + 4), size, header };
}

function parseMoov(buf) {
  const dv = new DataView(buf);
  const len = buf.byteLength;
  let off = 0;
  while (off + 8 <= len) {
    const h = boxHeader(dv, len, off);
    if (!h) break;
    const size = h.size === 0 ? len - off : h.size;
    if (size < h.header || off + size > len) break;
    if (h.type === 'mvhd') {
      const p = off + h.header;
      const plen = size - h.header;
      if (plen < 4) return { ...NONE_VIDEO };
      const version = dv.getUint8(p);
      let creation, timescale, duration;
      if (version === 0) {
        if (plen < 20) return { ...NONE_VIDEO };
        creation = dv.getUint32(p + 4, false);
        timescale = dv.getUint32(p + 12, false);
        duration = dv.getUint32(p + 16, false);
      } else if (version === 1) {
        if (plen < 32) return { ...NONE_VIDEO };
        creation = dv.getUint32(p + 4, false) * 4294967296 + dv.getUint32(p + 8, false);
        timescale = dv.getUint32(p + 20, false);
        duration = dv.getUint32(p + 24, false) * 4294967296 + dv.getUint32(p + 28, false);
      } else {
        return { ...NONE_VIDEO };
      }
      let at = null;
      if (creation > 0) {
        const d = new Date(MP4_EPOCH + creation * 1000);
        const year = d.getUTCFullYear();
        if (Number.isFinite(d.getTime()) && year >= 2000 && year <= 2100) at = d;
      }
      const durationSec = timescale > 0 ? duration / timescale : null;
      return { at, durationSec };
    }
    off += size;
  }
  return { ...NONE_VIDEO };
}

export async function mp4CreatedAt(file) {
  try {
    if (!file || typeof file.slice !== 'function' || typeof file.size !== 'number') return { ...NONE_VIDEO };
    const total = file.size;
    let off = 0;
    while (off + 8 <= total) {
      const head = new DataView(await file.slice(off, off + 16).arrayBuffer());
      const h = boxHeader(head, head.byteLength, 0);
      if (!h) break;
      const size = h.size === 0 ? total - off : h.size;
      if (size < h.header || size > total - off) break;
      if (h.type === 'moov') {
        if (size > MOOV_MAX) return { ...NONE_VIDEO };
        return parseMoov(await file.slice(off + h.header, off + size).arrayBuffer());
      }
      off += size;
    }
    return { ...NONE_VIDEO };
  } catch {
    return { ...NONE_VIDEO };
  }
}

export async function readCaptureInfo(file) {
  if (!file) return { kind: 'other', at: null, durationSec: null, source: null };
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  if (type === 'image/jpeg' || ext === '.jpg' || ext === '.jpeg') {
    const r = await photoTakenAt(file);
    return { kind: 'photo', at: r.at, durationSec: null, source: r.source };
  }
  if (type === 'video/mp4' || type === 'video/quicktime' || ext === '.mp4' || ext === '.mov' || ext === '.m4v') {
    const r = await mp4CreatedAt(file);
    return { kind: 'video', at: r.at, durationSec: r.durationSec, source: r.at ? 'mp4' : null };
  }
  return { kind: 'other', at: null, durationSec: null, source: null };
}
