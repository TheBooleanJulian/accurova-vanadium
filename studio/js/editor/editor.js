// Advanced timeline editor for one project (Accurova Vanadium browser app). Vanilla JS, no framework or bundler.
// Layout follows the usual editor shape: media bin (left), preview (centre), inspector (right), timeline (bottom).
// Video clips (BTS footage) sit on the Video track; photos sit on the Photos track and show as timed overlays.
// Clips can be placed by capture time (EXIF / MP4 dates) or by hand. Export is the next stage.

import { mediaStatus, addMedia, relinkMedia, readTimeline, saveTimeline } from '../store/projects.js';
import { pickAnyFiles, isVideoName, isImageName, humanSize, extOf } from '../store/files.js';
import { readCaptureInfo } from '../store/metadata.js';
import * as T from './timeline.js';

const LABEL_W = 84;
const ZOOM = { min: 8, max: 160, def: 40 };
const HISTORY_MAX = 100;
const DRAG_TYPE = 'application/x-vanadium-media';

const el = (tag, attrs = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value') node.value = String(v);
    else if (k === 'checked') node.checked = !!v;
    else if (k === 'disabled') node.disabled = !!v;
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
};

const kindOf = (m) => {
  if (['heic', 'heif'].includes(extOf(m.name))) return 'other';
  if (isVideoName(m.name) || String(m.type || '').startsWith('video/')) return 'video';
  if (isImageName(m.name) || String(m.type || '').startsWith('image/')) return 'photo';
  return 'other';
};

const fmtDate = (iso) => new Date(iso).toLocaleString('en-SG', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtRuler = (s) => {
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return m ? `${m}:${String(Math.floor(r)).padStart(2, '0')}` : `${Number(r.toFixed(2))}s`;
};
const withoutKeys = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

// Reads a video's length when its file header does not give one (element-based, so it works for any codec the browser plays).
function probeDuration(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    const done = (val) => { v.removeAttribute('src'); v.load(); resolve(val); };
    const timer = setTimeout(() => done(null), 8000);
    v.onloadedmetadata = () => { clearTimeout(timer); done(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null); };
    v.onerror = () => { clearTimeout(timer); done(null); };
    v.src = url;
  });
}

export async function mountEditor(host, { vfs, name, defaults = {} }) {
  const ed = new Editor(host, { vfs, name, defaults });
  await ed.start();
  return { destroy: () => ed.destroy() };
}

class Editor {
  constructor(host, { vfs, name, defaults }) {
    this.host = host;
    this.vfs = vfs;
    this.name = name;
    this.defaults = defaults;
    this.tl = null;
    this.media = [];
    this.byId = new Map();
    this.history = [];
    this.future = [];
    this.sel = null;
    this.t = 0;
    this.playing = false;
    this.raf = 0;
    this.lastTick = 0;
    this.pps = ZOOM.def;
    this.snap = true;
    this.alive = true;
    this.saveTimer = 0;
    this.pendingSave = false;
    this.saveChain = Promise.resolve();
    this.photoEls = new Map();
    this.videoClipId = null;
    this.videoUrl = null;
    this.videoWant = 0;
    this.onKey = (e) => this.keydown(e);
  }

  async start() {
    this.host.replaceChildren(el('div', { class: 'ed__loading', text: 'Opening the timeline…' }));
    this.tl = await readTimeline(this.vfs, this.name, {
      fps: Number(this.defaults.fps) || 30,
      aspect: this.defaults.aspect || '9:16',
    });
    if (!this.alive) return;
    this.build();
    this.host.replaceChildren(this.root);
    window.addEventListener('keydown', this.onKey);
    this.fitObserver = new ResizeObserver(() => this.fitStage());
    this.fitObserver.observe(this.stageWrap);
    await this.loadMedia();
  }

  destroy() {
    if (!this.alive) return;
    this.alive = false;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this.onKey);
    this.fitObserver?.disconnect();
    if (this.pendingSave) { clearTimeout(this.saveTimer); this.save(); }
    for (const m of this.byId.values()) if (m.url) URL.revokeObjectURL(m.url);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.host.replaceChildren();
  }

  // ---- layout ------------------------------------------------------------------------------------

  build() {
    this.statusEl = el('span', { class: 'ed__status', role: 'status' }, '');
    this.bin = el('div', { class: 'ed__bin-list' });
    this.binCount = el('span', { class: 'ed__muted' });

    this.video = el('video', { class: 'ed__video', playsinline: true, preload: 'auto' });
    this.video.addEventListener('loadedmetadata', () => {
      this.video.currentTime = this.videoWant;
      if (this.playing) this.video.play().catch(() => {});
    });
    this.video.addEventListener('error', () => this.setStatus('The browser could not play this clip. Check the file is still linked and is an MP4 or MOV the browser can play.', true));
    this.photoLayer = el('div', { class: 'ed__photos' });
    this.emptyMsg = el('div', { class: 'ed__empty', text: 'Nothing on the timeline at this time' });
    this.stage = el('div', { class: 'ed__stage' }, this.video, this.photoLayer, this.emptyMsg);
    this.stageWrap = el('div', { class: 'ed__stage-wrap' }, this.stage);
    this.tc = el('span', { class: 'ed__tc' });
    this.playBtn = el('button', { class: 'btn btn--sm btn--primary', type: 'button', onclick: () => this.toggle() }, 'Play');
    const transport = el('div', { class: 'ed__transport' },
      el('button', { class: 'btn btn--sm', type: 'button', title: 'Back to the start', onclick: () => { this.pause(); this.seek(0); } }, 'Start'),
      el('button', { class: 'btn btn--sm', type: 'button', title: 'One frame back (←)', onclick: () => { this.pause(); this.seek(this.t - 1 / this.tl.fps); } }, 'Frame −'),
      this.playBtn,
      el('button', { class: 'btn btn--sm', type: 'button', title: 'One frame forward (→)', onclick: () => { this.pause(); this.seek(this.t + 1 / this.tl.fps); } }, 'Frame +'),
      this.tc);
    this.inspector = el('div', { class: 'ed__inspector-body' });

    this.exportBtn = el('button', { class: 'btn btn--sm', type: 'button', disabled: true, title: 'Export arrives in the next stage' }, 'Export');
    this.undoBtn = el('button', { class: 'btn btn--sm btn--ghost', type: 'button', title: 'Undo (Ctrl+Z)', onclick: () => this.undo() }, 'Undo');
    this.redoBtn = el('button', { class: 'btn btn--sm btn--ghost', type: 'button', title: 'Redo (Ctrl+Shift+Z)', onclick: () => this.redo() }, 'Redo');
    const top = el('header', { class: 'ed__bar' },
      el('a', { class: 'btn btn--sm btn--ghost', href: `#/project/${encodeURIComponent(this.name)}` }, 'Back to project'),
      el('span', { class: 'ed__title', text: this.tl ? this.name : '' }),
      this.statusEl,
      el('span', { class: 'ed__spacer' }),
      this.undoBtn, this.redoBtn,
      el('button', { class: 'btn btn--sm', type: 'button', onclick: () => this.addFiles() }, 'Add media'),
      el('button', { class: 'btn btn--sm btn--primary', type: 'button', title: 'Put every dated clip where it was shot', onclick: () => this.placeAll() }, 'Place by capture time'),
      this.exportBtn);

    const binPanel = el('aside', { class: 'ed__panel ed__bin', 'aria-label': 'Media' },
      el('div', { class: 'ed__panel-head' }, el('span', { class: 'label' }, 'Media'), this.binCount),
      el('p', { class: 'ed__muted ed__hint' }, 'Drag files onto the timeline, or use Add. Photos and videos are placed by the date in their file.'),
      this.bin);
    const previewPanel = el('section', { class: 'ed__panel ed__preview', 'aria-label': 'Preview' }, this.stageWrap, transport);
    const inspectorPanel = el('aside', { class: 'ed__panel ed__inspector', 'aria-label': 'Inspector' },
      el('div', { class: 'ed__panel-head' }, el('span', { class: 'label' }, 'Inspector')),
      this.inspector);
    const workspace = el('div', { class: 'ed__workspace' }, binPanel, previewPanel, inspectorPanel);

    this.ruler = el('div', { class: 'ed__ruler', title: 'Click or drag to move the playhead' },
      el('div', { class: 'ed__label-spacer' }));
    this.rulerTrack = el('div', { class: 'ed__ruler-track' });
    this.ruler.append(this.rulerTrack);
    this.ruler.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.pause();
      this.seek(this.xToTime(e.clientX, this.rulerTrack));
      this.scrub(e);
    });
    this.rows = { video: this.makeRow('video', 'Video'), photo: this.makeRow('photo', 'Photos') };
    this.head = el('div', { class: 'ed__playhead' });
    this.tlInner = el('div', { class: 'ed__tl-inner' }, this.ruler, this.rows.video.row, this.rows.photo.row, this.head);
    this.scroll = el('div', { class: 'ed__tl-scroll' }, this.tlInner);
    this.snapBtn = el('label', { class: 'ed__toggle' },
      el('input', { type: 'checkbox', checked: this.snap, onchange: (e) => { this.snap = e.target.checked; } }), 'Snap');
    this.zoom = el('input', { type: 'range', class: 'ed__zoom', min: ZOOM.min, max: ZOOM.max, step: 1, value: this.pps, 'aria-label': 'Timeline zoom', oninput: (e) => { this.pps = Number(e.target.value); this.renderTimeline(); } });
    this.splitBtn = el('button', { class: 'btn btn--sm', type: 'button', title: 'Split the selected video clip at the playhead (S)', onclick: () => this.splitSelected() }, 'Split');
    this.deleteBtn = el('button', { class: 'btn btn--sm btn--danger', type: 'button', title: 'Remove the selected clip (Delete)', onclick: () => this.deleteSelected() }, 'Delete');
    const tools = el('div', { class: 'ed__tools' },
      this.splitBtn, this.deleteBtn, this.snapBtn,
      el('span', { class: 'ed__spacer' }),
      el('span', { class: 'ed__muted' }, 'Zoom'), this.zoom);
    const timeline = el('section', { class: 'ed__panel ed__timeline', 'aria-label': 'Timeline' }, tools, this.scroll);

    this.root = el('div', { class: 'ed' }, top, workspace, timeline);
  }

  makeRow(kind, label) {
    const lane = el('div', { class: `ed__lane ed__lane--${kind}`, 'data-track': kind });
    const row = el('div', { class: 'ed__row' }, el('div', { class: 'ed__label' }, label), lane);
    lane.addEventListener('pointerdown', (e) => this.lanePointer(e, lane));
    lane.addEventListener('dragover', (e) => {
      if (![...e.dataTransfer.types].includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    lane.addEventListener('drop', (e) => this.dropOn(e, kind, lane));
    return { row, lane };
  }

  fitStage() {
    if (!this.alive) return;
    const [w, h] = String(this.tl.aspect || '9:16').split(':').map(Number);
    const ratio = w > 0 && h > 0 ? w / h : 9 / 16;
    const box = this.stageWrap.getBoundingClientRect();
    if (!box.width || !box.height) return;
    let sw = box.width, sh = box.height;
    if (sw / sh > ratio) sw = sh * ratio; else sh = sw / ratio;
    this.stage.style.width = `${Math.floor(sw)}px`;
    this.stage.style.height = `${Math.floor(sh)}px`;
  }

  // ---- data --------------------------------------------------------------------------------------

  async loadMedia() {
    const list = await mediaStatus(this.vfs, this.name);
    const oldUrls = [...this.byId.values()].map((m) => m.url).filter(Boolean);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.videoClipId = null;
    this.videoUrl = null;
    for (const img of this.photoEls.values()) img.remove();
    this.photoEls.clear();

    this.media = [];
    this.byId = new Map();
    const capture = { ...this.tl.capture };
    let changed = false;
    for (const m of list) {
      const kind = m.ok ? kindOf(m) : kindOf({ name: m.name, type: m.type });
      const entry = { id: m.id, name: m.name, size: m.size, kind, ok: !!m.ok, url: null, capture: capture[m.id] || null };
      if (m.ok && m.file && kind !== 'other') entry.url = URL.createObjectURL(m.file);
      if (entry.url && !entry.capture) {
        const info = await readCaptureInfo(m.file);
        let durationSec = info.durationSec ?? null;
        if (kind === 'video' && !(durationSec > 0)) durationSec = await probeDuration(entry.url);
        entry.capture = {
          kind,
          at: info.at ? info.at.toISOString() : null,
          durationSec: kind === 'video' && durationSec > 0 ? durationSec : null,
        };
        capture[m.id] = entry.capture;
        changed = true;
      }
      this.media.push(entry);
      this.byId.set(m.id, entry);
    }
    for (const u of oldUrls) URL.revokeObjectURL(u);
    if (changed) {
      this.tl = { ...this.tl, capture };
      this.scheduleSave();
    }
    this.renderAll();
  }

  async addFiles() {
    const picked = await pickAnyFiles();
    if (!picked.ok || picked.cancelled) return;
    try {
      const r = await addMedia(this.vfs, this.name, picked.files);
      await this.loadMedia();
      this.setStatus(`Added ${r.added.length} file${r.added.length === 1 ? '' : 's'}${r.skipped ? `; ${r.skipped} already in this project` : ''}.`);
    } catch (e) {
      this.setStatus(`Could not add those files: ${e.message || e}`, true);
    }
  }

  async relink() {
    const picked = await pickAnyFiles();
    if (!picked.ok || picked.cancelled) return;
    try {
      const r = await relinkMedia(this.vfs, this.name, picked.files);
      await this.loadMedia();
      this.setStatus(`Linked ${r.fixed} file${r.fixed === 1 ? '' : 's'}.${r.missing.length ? ` Still missing: ${r.missing.join(', ')}.` : ''}`, r.missing.length > 0);
    } catch (e) {
      this.setStatus(`Could not link those files: ${e.message || e}`, true);
    }
  }

  // ---- state changes -----------------------------------------------------------------------------

  commit(next, before = this.tl) {
    if (next === before) return;
    this.history.push(before);
    if (this.history.length > HISTORY_MAX) this.history.shift();
    this.future = [];
    this.tl = next;
    this.afterChange();
  }

  undo() {
    if (!this.history.length) return;
    this.future.push(this.tl);
    this.tl = this.history.pop();
    this.afterChange();
  }

  redo() {
    if (!this.future.length) return;
    this.history.push(this.tl);
    this.tl = this.future.pop();
    this.afterChange();
  }

  afterChange() {
    if (this.sel && !T.findClip(this.tl, this.sel)) this.sel = null;
    this.renderAll();
    this.scheduleSave();
  }

  scheduleSave() {
    this.pendingSave = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 500);
  }

  save() {
    this.pendingSave = false;
    const snapshot = this.tl;
    this.saveChain = this.saveChain.then(async () => {
      try {
        await saveTimeline(this.vfs, this.name, snapshot);
        if (this.alive) this.setStatus(`Saved ${new Date().toLocaleTimeString('en-SG', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`);
      } catch (e) {
        if (this.alive) this.setStatus(`Could not save the timeline: ${e.message || e}`, true);
      }
    });
  }

  setStatus(msg, isError = false) {
    this.statusEl.textContent = msg;
    this.statusEl.className = `ed__status${isError ? ' ed__status--error' : ''}`;
  }

  select(id) {
    this.sel = id;
    this.renderTimeline();
    this.renderInspector();
  }

  renderAll() {
    this.renderBin();
    this.renderTimeline();
    this.renderInspector();
    this.renderFrame();
    this.updateTimecode();
    this.undoBtn.disabled = !this.history.length;
    this.redoBtn.disabled = !this.future.length;
    const c = this.sel ? T.findClip(this.tl, this.sel) : null;
    this.splitBtn.disabled = !(c && c.kind === 'video' && this.t > c.start && this.t < T.clipEnd(c));
    this.deleteBtn.disabled = !c;
  }

  // ---- media bin ---------------------------------------------------------------------------------

  renderBin() {
    this.binCount.textContent = `${this.media.length} file${this.media.length === 1 ? '' : 's'}`;
    const items = this.media.map((m) => this.binItem(m));
    if (!this.media.length) items.push(el('div', { class: 'ed__muted' }, 'No media yet. Use Add media to pick your BTS videos and photos.'));
    const missing = this.media.filter((m) => !m.ok);
    if (missing.length) items.push(el('button', { class: 'btn btn--sm', type: 'button', onclick: () => this.relink() }, `Find ${missing.length} missing file${missing.length === 1 ? '' : 's'}`));
    this.bin.replaceChildren(...items);
  }

  binItem(m) {
    const usable = m.ok && m.kind !== 'other';
    const cap = m.capture;
    let note;
    if (!m.ok) note = 'Not linked to a file';
    else if (m.kind === 'other') note = 'Not a photo or video this editor can use';
    else if (cap?.at) note = `Shot ${fmtDate(cap.at)}`;
    else note = 'No capture date in the file';
    const item = el('div', { class: `ed__media${usable && !cap?.at ? ' ed__media--warn' : ''}${usable ? '' : ' ed__media--off'}`, draggable: usable ? 'true' : 'false', 'data-id': m.id },
      el('span', { class: `ed__kind ed__kind--${m.kind}` }, m.kind === 'video' ? 'VID' : m.kind === 'photo' ? 'PIC' : 'FILE'),
      el('div', { class: 'ed__media-text' },
        el('span', { class: 'ed__media-name', title: m.name }, m.name),
        el('span', { class: 'ed__muted' }, `${humanSize(m.size || 0)} · ${note}`)),
      usable
        ? el('button', { class: 'btn btn--sm', type: 'button', title: 'Add at the playhead', onclick: () => this.addAtPlayhead(m.id) }, 'Add')
        : null);
    if (usable) {
      item.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(DRAG_TYPE, m.id);
        e.dataTransfer.effectAllowed = 'copy';
      });
    }
    return item;
  }

  makeClip(m, start) {
    const tl = this.tl;
    const kind = m.kind === 'photo' ? 'photo' : 'video';
    const len = kind === 'photo' ? tl.photo.dur : m.capture?.durationSec;
    if (!(len > 0)) return { error: `The length of ${m.name} is not known yet, so it cannot be placed.` };
    const s = Math.round(Math.max(0, start) * tl.fps) / tl.fps;
    return { clip: { id: T.nextId(tl.clips), mediaId: m.id, kind, start: s, in: 0, dur: Math.round(len * tl.fps) / tl.fps, muted: false } };
  }

  addClipFor(m, start) {
    const { clip, error } = this.makeClip(m, start);
    if (error) { this.setStatus(error, true); return; }
    this.commit({ ...this.tl, clips: T.sortClips([...this.tl.clips, clip]) });
    this.sel = clip.id;
    this.renderInspector();
  }

  addAtPlayhead(mediaId) {
    const m = this.byId.get(mediaId);
    if (m) this.addClipFor(m, this.t);
  }

  placeAll() {
    const items = [];
    for (const m of this.media) {
      if (!m.ok || m.kind === 'other' || !m.capture) continue;
      items.push({ mediaId: m.id, kind: m.kind, at: m.capture.at ? new Date(m.capture.at) : null, durationSec: m.kind === 'video' ? m.capture.durationSec : null });
    }
    if (!items.some((i) => i.at)) {
      this.setStatus('None of the linked files has a capture date. Drag them onto the timeline instead.', true);
      return;
    }
    const r = T.placeByCapture(this.tl, items);
    this.commit(r.timeline);
    this.pause();
    this.seek(0);
    const names = r.unplaced.map((u) => this.byId.get(u.mediaId)?.name || u.mediaId);
    this.setStatus(`Placed ${r.placed} item${r.placed === 1 ? '' : 's'} by capture time.${names.length ? ` Left out (no date or length): ${names.join(', ')}.` : ''}`, names.length > 0);
  }

  // ---- timeline ----------------------------------------------------------------------------------

  xToTime(clientX, ref) {
    return Math.max(0, (clientX - ref.getBoundingClientRect().left) / this.pps);
  }

  srcDur(clip) {
    return this.byId.get(clip.mediaId)?.capture?.durationSec || null;
  }

  renderTimeline() {
    const tl = this.tl;
    const end = Math.max(T.timelineDuration(tl), 30) + 20;
    const width = Math.ceil(end * this.pps);
    this.tlInner.style.width = `${LABEL_W + width}px`;
    this.rulerTrack.style.width = `${width}px`;
    this.renderRuler(end);
    const overlaps = T.overlappingVideoIds(tl);
    for (const kind of ['video', 'photo']) {
      const lane = this.rows[kind].lane;
      lane.style.width = `${width}px`;
      lane.replaceChildren(...tl.clips.filter((c) => c.kind === kind).map((c) => this.clipEl(c, overlaps.has(c.id))));
    }
    this.positionPlayhead();
  }

  renderRuler(end) {
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => s * this.pps >= 64) || 600;
    const ticks = [];
    for (let k = 0; k * step <= end; k++) {
      const s = k * step;
      ticks.push(el('div', { class: 'ed__tick', style: `left:${s * this.pps}px` }, el('span', {}, fmtRuler(s))));
    }
    this.rulerTrack.replaceChildren(...ticks);
  }

  clipEl(c, overlap) {
    const m = this.byId.get(c.mediaId);
    const missing = !m || !m.url;
    const cls = ['ed__clip', `ed__clip--${c.kind}`,
      c.id === this.sel ? 'is-selected' : '', overlap ? 'is-overlap' : '', c.muted ? 'is-muted' : '', missing ? 'is-missing' : '']
      .filter(Boolean).join(' ');
    return el('div', {
      class: cls, 'data-id': c.id,
      style: `left:${c.start * this.pps}px;width:${Math.max(8, c.dur * this.pps)}px`,
      title: `${m?.name || 'Missing file'} · starts ${T.formatTimecode(c.start, this.tl.fps)} · ${c.dur.toFixed(2)} s`,
    },
    el('span', { class: 'ed__clip-label' }, missing ? `Missing: ${m?.name || c.mediaId}` : m.name),
    el('span', { class: 'ed__trim ed__trim--start', 'data-trim': 'start' }),
    el('span', { class: 'ed__trim ed__trim--end', 'data-trim': 'end' }));
  }

  lanePointer(e, lane) {
    if (e.button !== 0) return;
    const clipEl = e.target.closest('.ed__clip');
    if (!clipEl) {
      this.select(null);
      this.pause();
      this.seek(this.xToTime(e.clientX, this.rulerTrack));
      this.scrub(e);
      return;
    }
    e.preventDefault();
    const id = clipEl.dataset.id;
    const edge = e.target.dataset?.trim || null;
    const base = this.tl;
    const clip = T.findClip(base, id);
    if (!clip) return;
    if (this.sel !== id) this.sel = id;
    const x0 = e.clientX;
    let moved = false;
    let working = base;
    const onMove = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      const dt = (ev.clientX - x0) / this.pps;
      if (edge) {
        let target = edge === 'start' ? clip.start + dt : T.clipEnd(clip) + dt;
        if (this.snap) target = T.snapTime(target, base, { threshold: 8 / this.pps, playhead: this.t });
        working = T.trimClip(base, id, edge, target, this.srcDur(clip));
      } else {
        let start = Math.max(0, clip.start + dt);
        if (this.snap) start = T.snapTime(start, base, { threshold: 8 / this.pps, playhead: this.t });
        working = T.moveClip(base, id, start);
      }
      this.tl = working;
      this.renderTimeline();
      this.renderInspector();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      if (moved && working !== base) this.commit(working, base);
      else { this.tl = base; this.renderAll(); }
      this.select(id);
      this.renderAll();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }

  scrub(e) {
    const move = (ev) => this.seek(this.xToTime(ev.clientX, this.rulerTrack));
    const up = () => window.removeEventListener('pointermove', move);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  dropOn(e, kind, lane) {
    const mid = e.dataTransfer.getData(DRAG_TYPE);
    if (!mid) return;
    e.preventDefault();
    const m = this.byId.get(mid);
    if (!m) return;
    if ((kind === 'photo') !== (m.kind === 'photo')) {
      this.setStatus(kind === 'photo' ? 'Photos go on the Photos track.' : 'Videos go on the Video track.', true);
      return;
    }
    this.addClipFor(m, this.xToTime(e.clientX, lane));
  }

  positionPlayhead() {
    this.head.style.left = `${LABEL_W + this.t * this.pps}px`;
    if (this.playing) {
      const x = LABEL_W + this.t * this.pps;
      const right = this.scroll.scrollLeft + this.scroll.clientWidth;
      if (x > right - 40 || x < this.scroll.scrollLeft + LABEL_W) this.scroll.scrollLeft = Math.max(0, x - 120);
    }
  }

  // ---- transport and preview ---------------------------------------------------------------------

  duration() {
    return T.timelineDuration(this.tl);
  }

  seek(t) {
    this.t = Math.min(Math.max(0, t), Math.max(0, this.duration()));
    this.renderFrame();
    this.positionPlayhead();
    this.updateTimecode();
    this.splitBtn.disabled = !this.canSplit();
  }

  canSplit() {
    const c = this.sel ? T.findClip(this.tl, this.sel) : null;
    return !!(c && c.kind === 'video' && this.t > c.start && this.t < T.clipEnd(c));
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  play() {
    if (this.playing) return;
    if (this.duration() <= 0) { this.setStatus('Add a clip to the timeline first.', true); return; }
    if (this.t >= this.duration()) this.t = 0;
    this.playing = true;
    this.playBtn.textContent = 'Pause';
    this.lastTick = performance.now();
    this.tick();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.playBtn.textContent = 'Play';
    cancelAnimationFrame(this.raf);
    this.video.pause();
    this.renderFrame();
  }

  tick() {
    if (!this.playing || !this.alive) return;
    const now = performance.now();
    this.t += (now - this.lastTick) / 1000;
    this.lastTick = now;
    if (this.t >= this.duration()) {
      this.t = this.duration();
      this.pause();
      this.positionPlayhead();
      this.updateTimecode();
      return;
    }
    this.renderFrame();
    this.positionPlayhead();
    this.updateTimecode();
    this.raf = requestAnimationFrame(() => this.tick());
  }

  renderFrame() {
    const f = T.frameAt(this.tl, this.t);
    this.showVideo(f.video);
    this.showPhotos(f.photos);
    this.emptyMsg.hidden = !!(f.video || f.photos.length);
  }

  showVideo(v) {
    const vid = this.video;
    if (!v) {
      if (this.videoClipId) { vid.pause(); vid.removeAttribute('src'); vid.load(); }
      this.videoClipId = null;
      this.videoUrl = null;
      vid.hidden = true;
      return;
    }
    const m = this.byId.get(v.clip.mediaId);
    if (!m?.url) { vid.hidden = true; return; }
    vid.hidden = false;
    vid.muted = !!v.clip.muted;
    this.videoWant = v.sourceTime;
    if (this.videoClipId !== v.clip.id || this.videoUrl !== m.url) {
      this.videoClipId = v.clip.id;
      this.videoUrl = m.url;
      vid.src = m.url;
    } else if (vid.readyState >= 1 && !vid.seeking) {
      const drift = vid.currentTime - v.sourceTime;
      if (Math.abs(drift) > (this.playing ? 0.3 : 0.02)) vid.currentTime = v.sourceTime;
    }
    if (this.playing) { if (vid.paused && vid.readyState >= 2) vid.play().catch(() => {}); }
    else if (!vid.paused) vid.pause();
  }

  showPhotos(list) {
    const want = new Set(list.map((x) => x.clip.id));
    for (const [id, img] of this.photoEls) {
      if (!want.has(id)) { img.remove(); this.photoEls.delete(id); }
    }
    for (const { clip, alpha } of list) {
      const m = this.byId.get(clip.mediaId);
      if (!m?.url) continue;
      let img = this.photoEls.get(clip.id);
      if (!img) {
        img = el('img', { class: 'ed__overlay', alt: '', draggable: 'false' });
        img.src = m.url;
        this.photoLayer.append(img);
        this.photoEls.set(clip.id, img);
      }
      const pos = clip.pos || this.tl.photo.pos;
      const scale = clip.scale ?? this.tl.photo.scale;
      img.className = `ed__overlay ed__overlay--${pos}`;
      img.style.width = `${Math.round(scale * 100)}%`;
      img.style.opacity = String(alpha);
    }
  }

  updateTimecode() {
    this.tc.textContent = `${T.formatTimecode(this.t, this.tl.fps)} / ${T.formatTimecode(this.duration(), this.tl.fps)}`;
  }

  // ---- inspector ---------------------------------------------------------------------------------

  renderInspector() {
    const c = this.sel ? T.findClip(this.tl, this.sel) : null;
    if (!c) { this.inspector.replaceChildren(...this.summaryPanel()); this.renderAllButtonsSafe(); return; }
    const m = this.byId.get(c.mediaId);
    const fps = this.tl.fps;
    const num = (value, attrs, apply) => el('input', {
      class: 'input input--mono', type: 'number', value: Number(value.toFixed(3)), ...attrs,
      onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) apply(v); else this.renderInspector(); },
    });
    const rows = [];
    rows.push(el('div', { class: 'ed__insp-head' },
      el('span', { class: `ed__kind ed__kind--${c.kind}` }, c.kind === 'video' ? 'VID' : 'PIC'),
      el('span', { class: 'ed__media-name', title: m?.name || '' }, m?.name || 'Missing file')));
    if (m?.capture?.at) rows.push(el('p', { class: 'ed__muted' }, `Shot ${fmtDate(m.capture.at)}`));
    if (!m?.url) rows.push(el('p', { class: 'ed__warn' }, 'This file is not linked. Use Find missing files in the Media list.'));
    if (c.kind === 'video' && overlapIds(this.tl).has(c.id)) rows.push(el('p', { class: 'ed__warn' }, 'Overlaps another video clip. The later one shows in the preview.'));
    rows.push(el('label', { class: 'field' }, el('span', { class: 'label' }, 'Start (s)'),
      num(c.start, { step: 1 / fps, min: 0 }, (v) => this.commit(T.moveClip(this.tl, c.id, v)))));
    rows.push(el('label', { class: 'field' }, el('span', { class: 'label' }, 'Length (s)'),
      num(c.dur, { step: 1 / fps, min: 0.1 }, (v) => {
        if (c.kind === 'photo') this.commit(T.setClipProps(this.tl, c.id, { dur: v }));
        else this.commit(T.trimClip(this.tl, c.id, 'end', c.start + v, this.srcDur(c)));
      })));
    rows.push(el('p', { class: 'ed__muted' }, `Ends at ${T.formatTimecode(T.clipEnd(c), fps)}`));
    if (c.kind === 'video') {
      rows.push(el('p', { class: 'ed__muted' }, `From ${c.in.toFixed(2)} s in the file${this.srcDur(c) ? ` (file is ${this.srcDur(c).toFixed(2)} s)` : ''}`));
      rows.push(el('label', { class: 'ed__toggle' },
        el('input', { type: 'checkbox', checked: c.muted, onchange: (e) => this.commit(T.setClipProps(this.tl, c.id, { muted: e.target.checked })) }),
        'Mute this clip'));
    } else {
      const pos = c.pos || this.tl.photo.pos;
      const scale = Math.round((c.scale ?? this.tl.photo.scale) * 100);
      rows.push(el('label', { class: 'field' }, el('span', { class: 'label' }, 'Position'),
        el('select', { class: 'input', onchange: (e) => this.commit(T.setClipProps(this.tl, c.id, { pos: e.target.value })) },
          ['center', 'top', 'bottom'].map((p) => el('option', { value: p, selected: p === pos }, p)))));
      rows.push(el('label', { class: 'field' }, el('span', { class: 'label' }, `Size (${scale}% of frame width)`),
        el('input', { type: 'range', min: 20, max: 100, step: 1, value: scale, onchange: (e) => this.commit(T.setClipProps(this.tl, c.id, { scale: Number(e.target.value) / 100 })) })));
      if (c.pos || c.scale !== undefined) {
        rows.push(el('button', { class: 'btn btn--sm btn--ghost', type: 'button', onclick: () => {
          const next = { ...this.tl, clips: this.tl.clips.map((x) => (x.id === c.id ? withoutKeys(x, ['pos', 'scale']) : x)) };
          this.commit(next);
        } }, 'Use the photo defaults'));
      }
    }
    rows.push(el('div', { class: 'row ed__insp-actions' },
      el('button', { class: 'btn btn--sm', type: 'button', disabled: !this.canSplit(), onclick: () => this.splitSelected() }, 'Split at playhead'),
      el('button', { class: 'btn btn--sm btn--danger', type: 'button', onclick: () => this.deleteSelected() }, 'Remove from timeline')));
    this.inspector.replaceChildren(...rows);
    this.renderAllButtonsSafe();
  }

  renderAllButtonsSafe() {
    this.splitBtn.disabled = !this.canSplit();
    this.deleteBtn.disabled = !(this.sel && T.findClip(this.tl, this.sel));
  }

  summaryPanel() {
    const vids = this.tl.clips.filter((c) => c.kind === 'video').length;
    const pics = this.tl.clips.filter((c) => c.kind === 'photo').length;
    const p = this.tl.photo;
    const num = (value, attrs, apply) => el('input', {
      class: 'input input--mono', type: 'number', value: Number(value.toFixed(2)), ...attrs,
      onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) apply(v); else this.renderInspector(); },
    });
    return [
      el('p', { class: 'ed__muted' }, 'Select a clip on the timeline to edit it. Drag a clip to move it, drag its ends to trim.'),
      el('p', { class: 'body-sm' }, `${vids} video clip${vids === 1 ? '' : 's'} · ${pics} photo overlay${pics === 1 ? '' : 's'} · ${T.formatTimecode(this.duration(), this.tl.fps)} long`),
      el('h3', { class: 'ed__sub' }, 'Photo overlay defaults'),
      el('label', { class: 'field' }, el('span', { class: 'label' }, 'Shows for (s)'),
        num(p.dur, { step: 0.5, min: 0.3, max: 60 }, (v) => this.commit({
          ...this.tl,
          photo: { ...p, dur: v },
          clips: this.tl.clips.map((c) => (c.kind === 'photo' ? { ...c, dur: v } : c)),
        }))),
      el('label', { class: 'field' }, el('span', { class: 'label' }, 'Fade in and out (s)'),
        num(p.fade, { step: 0.1, min: 0, max: 2 }, (v) => this.commit({ ...this.tl, photo: { ...p, fade: v } }))),
      el('label', { class: 'field' }, el('span', { class: 'label' }, 'Position'),
        el('select', { class: 'input', onchange: (e) => this.commit({ ...this.tl, photo: { ...p, pos: e.target.value } }) },
          ['center', 'top', 'bottom'].map((x) => el('option', { value: x, selected: x === p.pos }, x)))),
      el('label', { class: 'field' }, el('span', { class: 'label' }, `Size (${Math.round(p.scale * 100)}% of frame width)`),
        el('input', { type: 'range', min: 20, max: 100, step: 1, value: Math.round(p.scale * 100), onchange: (e) => this.commit({ ...this.tl, photo: { ...p, scale: Number(e.target.value) / 100 } }) })),
      el('p', { class: 'ed__muted' }, 'Length applies to every photo overlay. Position and size apply to photos that have not been set on their own.'),
    ];
  }

  // ---- editing actions ---------------------------------------------------------------------------

  splitSelected() {
    if (!this.sel || !this.canSplit()) return;
    this.commit(T.splitClip(this.tl, this.sel, this.t));
  }

  deleteSelected() {
    if (!this.sel) return;
    const id = this.sel;
    this.sel = null;
    this.commit(T.removeClip(this.tl, id));
  }

  keydown(e) {
    if (!this.alive || !this.root?.isConnected) return;
    const target = e.target;
    if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) {
      if (e.key === 'Escape') target.blur();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && key === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod) return;
    switch (e.key) {
      case ' ': e.preventDefault(); this.toggle(); break;
      case 's': case 'S': e.preventDefault(); this.splitSelected(); break;
      case 'Delete': case 'Backspace': e.preventDefault(); this.deleteSelected(); break;
      case 'ArrowLeft': e.preventDefault(); this.pause(); this.seek(this.t - (e.shiftKey ? 1 : 1 / this.tl.fps)); break;
      case 'ArrowRight': e.preventDefault(); this.pause(); this.seek(this.t + (e.shiftKey ? 1 : 1 / this.tl.fps)); break;
      case 'Home': this.pause(); this.seek(0); break;
      case 'Escape': this.select(null); break;
      default: break;
    }
  }
}

function overlapIds(tl) {
  return T.overlappingVideoIds(tl);
}
