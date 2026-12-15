// Clip editor: import a video (+ backing and guide audio), draft lines from subtitles or by hand,
// time them on the timeline, set up characters and portraits, trim, test, and save to the library.

import { $ } from '../app';
import { CATEGORIES, type Character, type ClipManifest, type Effect, type Line } from '../clip';
import { AUDIO_EXT, LIMITS, VIDEO_EXT, validateManifest } from '../clipBundle';
import { h } from '../dom';
import { exportFolder, saveClip } from '../library';
import { parseSubtitles } from './subtitles';
import { computePeaks, Timeline } from './timeline';

export interface EditorHooks {
  testPlay(files: Map<string, Blob>): Promise<void>;
  saved(): void;
}

interface Draft {
  id: string;
  title: string;
  language: string;
  ageRating: ClipManifest['ageRating'];
  category: string;
  sourceStartMs: number;
  durationMs: number;
  characters: Character[];
  lines: Line[];
  portraits: Map<string, Blob>;
  video: Blob | null;
  videoExt: string;
  videoName: string;
  videoDurationMs: number;
  backing: Blob | null;
  backingExt: string;
  backingName: string;
  guide: Blob | null;
  guideExt: string;
  guideName: string;
}

type Snap = Pick<Draft, 'sourceStartMs' | 'durationMs' | 'characters' | 'lines' | 'portraits'>;

const PALETTE = ['#2a9d8f', '#e07a3f', '#8e7cc3', '#e9c46a', '#d1495b', '#3d8bd4', '#6aa84f', '#c27ba0'];
const MAX_SOURCE_MS = 10 * 60_000;
const RUN_IN_MS = 400;

const textOf = (l: Line) => Object.values(l.text)[0] ?? '';
const extOf = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
const fmt = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};
const uid = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;

function emptyDraft(): Draft {
  return {
    id: uid('clip-'),
    title: '',
    language: 'en',
    ageRating: 'everyone',
    category: 'Comedy',
    sourceStartMs: 0,
    durationMs: 10_000,
    characters: [{ id: 'c1', name: 'Character 1', color: PALETTE[0] }],
    lines: [],
    portraits: new Map(),
    video: null,
    videoExt: '',
    videoName: '',
    videoDurationMs: 0,
    backing: null,
    backingExt: '',
    backingName: '',
    guide: null,
    guideExt: '',
    guideName: '',
  };
}

export class Editor {
  dirty = false;
  private d = emptyDraft();
  private base: Snap;
  private undoStack: Snap[] = [];
  private redoStack: Snap[] = [];
  private selected: string | null = null;
  private peaksAll: Float32Array = new Float32Array(0);
  private videoUrl = '';
  private grabbing: string | null = null;
  private trim: { inMs: number; outMs: number } | null = null;
  private stopAtMs: number | null = null;
  private bitmaps = new Map<string, { blob: Blob; bmp: ImageBitmap }>();
  private toastTimer = 0;
  private tl: Timeline;
  private video = $<HTMLVideoElement>('edVideoEl');

  constructor(private hooks: EditorHooks) {
    this.base = this.snap();
    this.tl = new Timeline(
      $<HTMLCanvasElement>('edTimeline'),
      () => ({
        durationMs: this.d.durationMs,
        characters: this.d.characters,
        lines: this.d.lines,
        peaks: this.peaksAll.subarray(Math.floor(this.d.sourceStartMs / 10)),
        selectedId: this.selected,
        playheadMs: this.playheadMs(),
        trim: this.trim ? { inMs: this.trim.inMs - this.d.sourceStartMs, outMs: this.trim.outMs - this.d.sourceStartMs } : null,
      }),
      {
        select: (id) => this.select(id),
        seek: (ms) => this.seek(ms),
        edited: () => this.syncInspectorTimes(),
        committed: () => this.commit(),
        addLine: (cid, ms) => this.addLine(cid, ms),
      },
    );
    this.bind();
    this.renderAll();
    requestAnimationFrame(() => this.frame());
  }

  // ---------- undo ----------

  private snap(): Snap {
    return {
      sourceStartMs: this.d.sourceStartMs,
      durationMs: this.d.durationMs,
      characters: structuredClone(this.d.characters),
      lines: structuredClone(this.d.lines),
      portraits: new Map(this.d.portraits),
    };
  }

  /** Call after every change: the previous state becomes an undo step. */
  private commit(): void {
    this.undoStack.push(this.base);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.base = this.snap();
    this.dirty = true;
    this.renderAll();
  }

  private restore(s: Snap): void {
    Object.assign(this.d, structuredClone({ ...s, portraits: undefined }), { portraits: new Map(s.portraits) });
    this.base = this.snap();
    if (this.selected && !this.d.lines.some((l) => l.id === this.selected)) this.selected = null;
    this.dirty = true;
    this.renderAll();
  }

  undo(): void {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.snap());
    this.restore(s);
    this.status('Undone.');
  }

  redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.snap());
    this.restore(s);
  }

  // ---------- media ----------

  private playheadMs(): number {
    return this.d.video ? this.video.currentTime * 1000 - this.d.sourceStartMs : 0;
  }

  private seek(ms: number): void {
    if (!this.d.video) return;
    this.video.currentTime = (Math.min(Math.max(0, ms), this.d.durationMs) + this.d.sourceStartMs) / 1000;
  }

  togglePlay(): void {
    if (!this.d.video) return;
    if (this.video.paused) {
      if (this.playheadMs() >= this.d.durationMs - 50) this.seek(0);
      this.stopAtMs = null;
      void this.video.play();
    } else this.video.pause();
  }

  private playLine(l: Line): void {
    this.seek(l.startMs - RUN_IN_MS);
    this.stopAtMs = l.endMs + 300;
    void this.video.play();
  }

  private frame(): void {
    if (!$('editorScreen').hidden) {
      const t = this.playheadMs();
      if (!this.video.paused && (t >= this.d.durationMs || (this.stopAtMs !== null && t >= this.stopAtMs))) {
        this.video.pause();
        this.stopAtMs = null;
      }
      if (!this.video.paused) this.tl.follow(t);
      this.tl.draw();
      $('edTime').textContent = `${fmt(t)} / ${fmt(this.d.durationMs)}`;
      $('edPlay').textContent = this.video.paused ? '▶' : '❚❚';
      const active = this.d.lines.find((l) => t >= l.startMs && t <= l.endMs);
      const cap = $('edCaption');
      cap.hidden = !active;
      if (active) cap.textContent = `${this.d.characters.find((c) => c.id === active.characterId)?.name ?? ''}: ${textOf(active)}`;
    }
    requestAnimationFrame(() => this.frame());
  }

  private async setVideo(blob: Blob, name: string): Promise<void> {
    const ext = extOf(name);
    if (!(ext in VIDEO_EXT)) return this.status('Use an MP4 (H.264) or WebM video.');
    if (blob.size > LIMITS.video) return this.status(`Videos can be at most ${LIMITS.video >> 20} MB.`);
    if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
    this.videoUrl = URL.createObjectURL(blob);
    const v = this.video;
    const ok = await new Promise<boolean>((res) => {
      v.onloadedmetadata = () => res(true);
      v.onerror = () => res(false);
      v.src = this.videoUrl;
    });
    if (!ok || !Number.isFinite(v.duration)) return this.status('This video cannot be played here. Use H.264 MP4 or VP8/VP9 WebM.');
    const durMs = Math.round(v.duration * 1000);
    if (durMs > MAX_SOURCE_MS) return this.status('Videos can be at most 10 minutes long (the clip itself at most 2:30).');
    const isNew = !this.d.video;
    Object.assign(this.d, { video: blob, videoExt: ext, videoName: name, videoDurationMs: durMs });
    if (isNew) {
      this.d.sourceStartMs = 0;
      this.d.durationMs = Math.min(durMs, LIMITS.maxDurationMs);
      if (!this.d.title) this.d.title = name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 120);
      this.base = this.snap();
    } else if (this.d.sourceStartMs + this.d.durationMs > durMs) {
      this.d.durationMs = Math.max(1000, durMs - this.d.sourceStartMs);
      this.commit();
    }
    this.dirty = true;
    if (durMs > LIMITS.maxDurationMs) this.status('The video is longer than 2:30, so the clip uses the first 2:30. Use Trim to pick another part.');
    void this.loadPeaks();
    this.tl.fit();
    this.renderAll();
  }

  /** Waveform from the guide voices if there are any, else from the video's own audio. */
  private async loadPeaks(): Promise<void> {
    const src = this.d.guide ?? this.d.video;
    this.peaksAll = new Float32Array(0);
    if (!src) return;
    try {
      const ctx = new OfflineAudioContext(1, 1, 8000);
      this.peaksAll = computePeaks(await ctx.decodeAudioData(await src.arrayBuffer()));
    } catch {
      /* no audio track: the timeline shows no waveform */
    }
  }

  private setAudio(kind: 'backing' | 'guide', blob: Blob, name: string): void {
    const ext = extOf(name);
    if (!(ext in AUDIO_EXT)) return this.status(`Use one of: ${Object.keys(AUDIO_EXT).join(', ')}.`);
    if (blob.size > LIMITS.audio) return this.status(`Audio files can be at most ${LIMITS.audio >> 20} MB.`);
    if (kind === 'backing') Object.assign(this.d, { backing: blob, backingExt: ext, backingName: name });
    else {
      Object.assign(this.d, { guide: blob, guideExt: ext, guideName: name });
      void this.loadPeaks();
    }
    this.dirty = true;
    this.renderAll();
  }

  // ---------- lines ----------

  private select(id: string | null): void {
    this.selected = id;
    this.renderInspector();
  }

  private get line(): Line | undefined {
    return this.d.lines.find((l) => l.id === this.selected);
  }

  private addLine(characterId?: string, atMs = this.playheadMs()): void {
    const cid = characterId ?? this.line?.characterId ?? this.d.characters[0]?.id;
    if (!cid) return;
    const start = Math.min(Math.max(0, Math.round(atMs)), Math.max(0, this.d.durationMs - 500));
    const l: Line = { id: uid('l'), characterId: cid, startMs: start, endMs: Math.min(this.d.durationMs, start + 1500), text: { [this.d.language]: 'New line' } };
    this.d.lines.push(l);
    this.d.lines.sort((a, b) => a.startMs - b.startMs);
    this.selected = l.id;
    this.commit();
    const ta = document.getElementById('edLineText') as HTMLTextAreaElement | null;
    ta?.focus();
    ta?.select();
  }

  private deleteLine(): void {
    if (!this.line) return;
    this.d.lines = this.d.lines.filter((l) => l.id !== this.selected);
    this.selected = null;
    this.commit();
  }

  private setEdge(edge: 'start' | 'end'): void {
    const l = this.line;
    if (!l) return;
    const t = Math.round(Math.min(Math.max(0, this.playheadMs()), this.d.durationMs));
    if (edge === 'start') {
      if (t >= l.endMs - 150) l.endMs = Math.min(this.d.durationMs, t + (l.endMs - l.startMs));
      l.startMs = t;
    } else {
      if (t <= l.startMs + 150) return this.status('The end must come after the start.');
      l.endMs = t;
    }
    this.commit();
  }

  private syncInspectorTimes(): void {
    const l = this.line;
    for (const [id, v] of [['edStart', l?.startMs], ['edEnd', l?.endMs]] as const) {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el && v !== undefined && document.activeElement !== el) el.value = (v / 1000).toFixed(2);
    }
  }

  // ---------- characters ----------

  private addCharacter(name?: string): Character | null {
    if (this.d.characters.length >= LIMITS.maxCharacters) {
      this.status(`A clip can have at most ${LIMITS.maxCharacters} characters.`);
      return null;
    }
    const used = new Set(this.d.characters.map((c) => c.id));
    let n = this.d.characters.length + 1;
    while (used.has(`c${n}`)) n++;
    const c: Character = { id: `c${n}`, name: name ?? `Character ${n}`, color: PALETTE[(n - 1) % PALETTE.length] };
    this.d.characters.push(c);
    return c;
  }

  private removeCharacter(c: Character): void {
    if (this.d.characters.length === 1) return this.status('A clip needs at least one character.');
    const rest = this.d.characters.filter((x) => x !== c);
    const count = this.d.lines.filter((l) => l.characterId === c.id).length;
    if (count && !confirm(`${c.name} has ${count} line(s). Give them to ${rest[0].name}?`)) return;
    this.d.lines.forEach((l) => l.characterId === c.id && (l.characterId = rest[0].id));
    this.d.characters = rest;
    this.d.portraits.delete(c.id);
    this.commit();
  }

  private grabPortrait(e: MouseEvent): void {
    const id = this.grabbing;
    const v = this.video;
    if (!id || !v.videoWidth) return;
    const r = v.getBoundingClientRect();
    const scale = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const fx = (e.clientX - r.left - (r.width - v.videoWidth * scale) / 2) / scale;
    const fy = (e.clientY - r.top - (r.height - v.videoHeight * scale) / 2) / scale;
    const size = Math.round(Math.min(v.videoWidth, v.videoHeight) * 0.45);
    const sx = Math.min(Math.max(0, fx - size / 2), v.videoWidth - size);
    const sy = Math.min(Math.max(0, fy - size / 2), v.videoHeight - size);
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    c.getContext('2d')!.drawImage(v, sx, sy, size, size, 0, 0, 256, 256);
    this.grabbing = null;
    $('edGrabHint').hidden = true;
    c.toBlob(
      (blob) => {
        if (!blob) return;
        this.d.portraits.set(id, blob);
        this.commit();
      },
      'image/webp',
      0.9,
    );
  }

  private async drawPortrait(canvas: HTMLCanvasElement, c: Character): Promise<void> {
    const g = canvas.getContext('2d')!;
    const { width: w } = canvas;
    const blob = this.d.portraits.get(c.id);
    let bmp: ImageBitmap | undefined;
    if (blob) {
      const cached = this.bitmaps.get(c.id);
      if (cached?.blob === blob) bmp = cached.bmp;
      else {
        bmp = await createImageBitmap(blob);
        this.bitmaps.set(c.id, { blob, bmp });
      }
    }
    g.clearRect(0, 0, w, w);
    g.save();
    g.beginPath();
    g.arc(w / 2, w / 2, w / 2, 0, Math.PI * 2);
    g.clip();
    if (bmp) g.drawImage(bmp, 0, 0, w, w);
    else {
      g.fillStyle = c.color ?? '#555';
      g.fillRect(0, 0, w, w);
      g.fillStyle = '#fff';
      g.font = `600 ${w / 2}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(c.name.slice(0, 1).toUpperCase(), w / 2, w / 2 + 1);
    }
    g.restore();
  }

  // ---------- subtitles ----------

  private importSubtitles(text: string, name: string): void {
    const cues = parseSubtitles(text, name)
      .map((c) => ({ ...c, startMs: c.startMs - this.d.sourceStartMs, endMs: c.endMs - this.d.sourceStartMs }))
      .filter((c) => c.startMs >= 0 && c.endMs <= this.d.durationMs);
    if (!cues.length) return this.status('No subtitles fall inside the clip. Check the file, or trim to the part they cover.');
    if (this.d.lines.length && !confirm(`Replace the ${this.d.lines.length} existing line(s) with ${cues.length} from ${name}?`)) return;

    const bySpeaker = new Map<string, Character>();
    for (const c of this.d.characters) bySpeaker.set(c.name.toLowerCase(), c);
    const speakers = [...new Set(cues.map((c) => c.speaker).filter((s): s is string => !!s))];
    // Placeholder characters with no lines yet make way for the speakers the file names.
    if (speakers.length && this.d.lines.length === 0) {
      this.d.characters = this.d.characters.filter((c) => !/^Character \d+$/.test(c.name));
      bySpeaker.clear();
      for (const c of this.d.characters) bySpeaker.set(c.name.toLowerCase(), c);
    }
    for (const s of speakers) {
      if (bySpeaker.has(s.toLowerCase())) continue;
      const c = this.addCharacter(s.slice(0, 40));
      if (c) bySpeaker.set(s.toLowerCase(), c);
    }
    if (!this.d.characters.length) this.addCharacter();
    const fallback = this.d.characters[this.d.characters.length - 1];
    const plain = this.d.characters[0];
    this.d.lines = cues.map((c) => ({
      id: uid('l'),
      characterId: c.speaker ? (bySpeaker.get(c.speaker.toLowerCase()) ?? fallback).id : plain.id,
      startMs: Math.round(c.startMs),
      endMs: Math.round(c.endMs),
      text: { [this.d.language]: c.text.slice(0, 500) },
    }));
    this.selected = null;
    this.commit();
    const extra = speakers.length > this.d.characters.length ? ` ${speakers.length} speakers, so some share the last character.` : '';
    this.status(`Imported ${cues.length} lines${speakers.length ? ` from ${speakers.length} speaker(s)` : ''}.${extra} Check who says each line.`);
  }

  // ---------- trim ----------

  private openTrim(): void {
    if (!this.d.video) return this.status('Import a video first.');
    this.trim = { inMs: this.d.sourceStartMs, outMs: this.d.sourceStartMs + this.d.durationMs };
    $('edTrim').hidden = false;
    this.renderTrim();
  }

  private trimLosses(): Line[] {
    const t = this.trim!;
    return this.d.lines.filter((l) => l.startMs + this.d.sourceStartMs < t.inMs || l.endMs + this.d.sourceStartMs > t.outMs);
  }

  private trimProblem(): string | null {
    const t = this.trim!;
    if (t.inMs < 0 || t.outMs > this.d.videoDurationMs) return `Stay within the video (0:00–${fmt(this.d.videoDurationMs)}).`;
    if (t.outMs - t.inMs < 1000) return 'Keep at least 1 second.';
    if (t.outMs - t.inMs > LIMITS.maxDurationMs) return 'A clip can be at most 2:30 long.';
    return null;
  }

  private renderTrim(): void {
    const t = this.trim;
    if (!t) return;
    ($('edTrimIn') as HTMLInputElement).value = (t.inMs / 1000).toFixed(2);
    ($('edTrimOut') as HTMLInputElement).value = (t.outMs / 1000).toFixed(2);
    const problem = this.trimProblem();
    const lost = this.trimLosses();
    $('edTrimInfo').replaceChildren(
      h('p', {}, `Keeps ${fmt(t.inMs)}–${fmt(t.outMs)} of the video (${((t.outMs - t.inMs) / 1000).toFixed(1)} s).`),
      problem
        ? h('p', { class: 'error' }, problem)
        : lost.length
          ? h('p', {}, `These ${lost.length} line(s) go: `, h('span', { class: 'muted' }, lost.map((l) => `"${textOf(l).slice(0, 40)}"`).join(', ')))
          : h('p', { class: 'muted' }, 'No lines are removed.'),
    );
    $<HTMLButtonElement>('edTrimApply').disabled = !!problem;
  }

  private applyTrim(): void {
    const t = this.trim;
    if (!t || this.trimProblem()) return;
    const lost = new Set(this.trimLosses().map((l) => l.id));
    const shift = this.d.sourceStartMs - t.inMs;
    this.d.lines = this.d.lines.filter((l) => !lost.has(l.id)).map((l) => ({ ...l, startMs: l.startMs + shift, endMs: l.endMs + shift }));
    this.d.sourceStartMs = Math.round(t.inMs);
    this.d.durationMs = Math.round(t.outMs - t.inMs);
    this.trim = null;
    $('edTrim').hidden = true;
    this.selected = null;
    this.commit();
    this.tl.fit();
    this.seek(0);
    this.toast(`Trimmed to ${(this.d.durationMs / 1000).toFixed(1)} s${lost.size ? `, ${lost.size} line(s) removed` : ''}.`, () => {
      this.undo();
      this.tl.fit();
    });
  }

  private toast(text: string, undo: () => void): void {
    const el = $('edToast');
    clearTimeout(this.toastTimer);
    el.replaceChildren(
      h('span', {}, text),
      h('button', { class: 'small', onclick: () => ((el.hidden = true), undo()) }, 'Undo'),
    );
    el.hidden = false;
    this.toastTimer = window.setTimeout(() => (el.hidden = true), 10_000);
  }

  // ---------- build / save ----------

  private build(): { manifest?: ClipManifest; files: Map<string, Blob>; problems: string[] } {
    const d = this.d;
    if (!d.video) return { files: new Map(), problems: ['Import a video first.'] };
    const files = new Map<string, Blob>();
    const raw = {
      formatVersion: 1,
      id: d.id,
      title: d.title.trim() || 'Untitled clip',
      language: d.language || 'en',
      ageRating: d.ageRating,
      category: d.category,
      durationMs: Math.round(d.durationMs),
      sourceStartMs: Math.round(d.sourceStartMs),
      video: `video.${d.videoExt}`,
      backing: d.backing ? `backing.${d.backingExt}` : undefined,
      guide: d.guide ? `guide.${d.guideExt}` : undefined,
      characters: d.characters.map((c) => ({ id: c.id, name: c.name.trim() || 'Unnamed', color: c.color, portrait: d.portraits.has(c.id) ? `portraits/${c.id}.webp` : undefined })),
      lines: d.lines.map((l) => ({
        id: l.id,
        characterId: l.characterId,
        startMs: Math.round(l.startMs),
        endMs: Math.min(Math.round(l.endMs), Math.round(d.durationMs)),
        text: { [d.language || 'en']: textOf(l).trim() },
        effects: l.effects?.length ? l.effects : undefined,
      })),
    };
    files.set('clip.json', new Blob([JSON.stringify(raw, null, 2)], { type: 'application/json' }));
    files.set(raw.video, d.video);
    if (d.backing) files.set(raw.backing!, d.backing);
    if (d.guide) files.set(raw.guide!, d.guide);
    for (const [id, blob] of d.portraits) if (d.characters.some((c) => c.id === id)) files.set(`portraits/${id}.webp`, blob);
    const { manifest, problems } = validateManifest(raw, files);
    return { manifest, files, problems };
  }

  private checked(): { manifest: ClipManifest; files: Map<string, Blob>; notes: string } | null {
    const r = this.build();
    if (!r.manifest) {
      this.status(`Not ready yet: ${r.problems.slice(0, 3).join(' ')}`);
      return null;
    }
    const idle = this.d.characters.filter((c) => !this.d.lines.some((l) => l.characterId === c.id)).map((c) => c.name);
    const notes = [
      this.d.backing ? '' : 'No backing track yet: players will hear the original voices under theirs.',
      idle.length ? `${idle.join(', ')} ${idle.length === 1 ? 'has' : 'have'} no lines and won't be cast.` : '',
    ].filter(Boolean);
    this.status(notes.join(' '));
    return { manifest: r.manifest, files: r.files, notes: notes.join(' ') };
  }

  async save(): Promise<void> {
    const c = this.checked();
    if (!c) return;
    await saveClip(c.manifest, c.files, 'made');
    this.dirty = false;
    this.status(`Saved "${c.manifest.title}" to your library. ${c.notes}`);
    this.hooks.saved();
  }

  // ---------- loading ----------

  newClip(): void {
    if (this.dirty && !confirm('Discard the unsaved changes to this clip?')) return;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.d = emptyDraft();
    this.peaksAll = new Float32Array(0);
    this.selected = null;
    this.trim = null;
    this.undoStack = [];
    this.redoStack = [];
    this.base = this.snap();
    this.dirty = false;
    $('edTrim').hidden = true;
    this.renderAll();
  }

  /** Opens a clip from the library (its files were validated when saved and are checked again here). */
  async open(files: Map<string, Blob>): Promise<void> {
    if (this.dirty && !confirm('Discard the unsaved changes to this clip?')) return;
    const raw = JSON.parse(await files.get('clip.json')!.text());
    const { manifest: m, problems } = validateManifest(raw, files);
    if (!m) return this.status(`This clip can't be opened: ${problems[0]}`);
    this.dirty = false;
    this.d = {
      ...emptyDraft(),
      id: m.id,
      title: m.title,
      language: m.language,
      ageRating: m.ageRating,
      category: m.category ?? 'Other',
      sourceStartMs: m.sourceStartMs ?? 0,
      durationMs: m.durationMs,
      characters: m.characters.map(({ portrait: _p, ...c }) => c),
      lines: m.lines,
      portraits: new Map(m.characters.filter((c) => c.portrait).map((c) => [c.id, files.get(c.portrait!)!])),
    };
    if (m.backing) Object.assign(this.d, { backing: files.get(m.backing), backingExt: extOf(m.backing), backingName: m.backing });
    if (m.guide) Object.assign(this.d, { guide: files.get(m.guide), guideExt: extOf(m.guide), guideName: m.guide });
    this.selected = null;
    this.undoStack = [];
    this.redoStack = [];
    await this.setVideo(files.get(m.video!)!, m.video!);
    this.base = this.snap();
    this.dirty = false;
    this.tl.fit();
    this.status(`Editing "${m.title}". Saving replaces the library copy.`);
  }

  // ---------- UI ----------

  private status(text: string): void {
    $('edStatus').textContent = text;
  }

  private pickFile(accept: string, then: (f: File) => void): void {
    const input = $<HTMLInputElement>('edFile');
    input.accept = accept;
    input.value = '';
    input.onchange = () => input.files?.[0] && then(input.files[0]);
    input.click();
  }

  private bind(): void {
    const d = () => this.d;
    $('edNew').onclick = () => this.newClip();
    $('edVideo').onclick = () => this.pickFile('.mp4,.m4v,.webm,video/mp4,video/webm', (f) => void this.setVideo(f, f.name));
    $('edBacking').onclick = () => this.pickFile(Object.keys(AUDIO_EXT).map((e) => `.${e}`).join(','), (f) => this.setAudio('backing', f, f.name));
    $('edGuide').onclick = () => this.pickFile(Object.keys(AUDIO_EXT).map((e) => `.${e}`).join(','), (f) => this.setAudio('guide', f, f.name));
    $('edSubs').onclick = () => this.pickFile('.srt,.vtt,.ass,.ssa', (f) => void f.text().then((t) => this.importSubtitles(t, f.name)));
    $('edTrimBtn').onclick = () => this.openTrim();
    $('edPlay').onclick = () => this.togglePlay();
    $('edAddChar').onclick = () => this.addCharacter() && this.commit();
    $('edSave').onclick = () => void this.save();
    $('edTest').onclick = () => {
      const c = this.checked();
      if (c) void this.hooks.testPlay(c.files);
    };
    $('edExport').onclick = async () => {
      const c = this.checked();
      if (c) this.status(await exportFolder(c.files, c.manifest.title).catch((e) => `Export cancelled: ${(e as Error).message}`));
    };

    $<HTMLInputElement>('edTitle').oninput = (e) => ((d().title = (e.target as HTMLInputElement).value), (this.dirty = true));
    $<HTMLInputElement>('edLanguage').onchange = (e) => ((d().language = (e.target as HTMLInputElement).value.trim().slice(0, 12) || 'en'), (this.dirty = true));
    $<HTMLSelectElement>('edAge').onchange = (e) => ((d().ageRating = (e.target as HTMLSelectElement).value as Draft['ageRating']), (this.dirty = true));
    $<HTMLSelectElement>('edCategory').replaceChildren(...CATEGORIES.map((c) => h('option', { value: c }, c)));
    $<HTMLSelectElement>('edCategory').onchange = (e) => ((d().category = (e.target as HTMLSelectElement).value), (this.dirty = true));

    const trimInput = (key: 'inMs' | 'outMs') => (e: Event) => {
      if (!this.trim) return;
      this.trim[key] = Math.round(Number((e.target as HTMLInputElement).value) * 1000);
      this.renderTrim();
    };
    $('edTrimIn').oninput = trimInput('inMs');
    $('edTrimOut').oninput = trimInput('outMs');
    $('edTrimInPh').onclick = () => this.trim && ((this.trim.inMs = Math.round(this.video.currentTime * 1000)), this.renderTrim());
    $('edTrimOutPh').onclick = () => this.trim && ((this.trim.outMs = Math.round(this.video.currentTime * 1000)), this.renderTrim());
    $('edTrimApply').onclick = () => this.applyTrim();
    $('edTrimCancel').onclick = () => ((this.trim = null), ($('edTrim').hidden = true));
    // During trim the preview may go anywhere in the source video.
    this.video.addEventListener('click', (e) => (this.grabbing ? this.grabPortrait(e) : this.togglePlay()));
  }

  /** Editor keys; returns true when handled. */
  handleKey(e: KeyboardEvent): boolean {
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && k === 'z') e.shiftKey ? this.redo() : this.undo();
    else if (mod && k === 'y') this.redo();
    else if (mod && k === 's') void this.save();
    else if (mod) return false;
    else if (k === ' ') this.togglePlay();
    else if (k === '[') this.setEdge('start');
    else if (k === ']') this.setEdge('end');
    else if (k === 'n') this.addLine();
    else if (k === 'delete' || k === 'backspace') this.deleteLine();
    else if (k === 'arrowleft' || k === 'arrowright') this.seek(this.playheadMs() + (k === 'arrowleft' ? -1 : 1) * (e.shiftKey ? 1000 : 100));
    else if (k === 'escape') ((this.grabbing = null), ($('edGrabHint').hidden = true));
    else return false;
    e.preventDefault();
    return true;
  }

  private renderAll(): void {
    const d = this.d;
    $<HTMLInputElement>('edTitle').value = d.title;
    $<HTMLInputElement>('edLanguage').value = d.language;
    $<HTMLSelectElement>('edAge').value = d.ageRating;
    $<HTMLSelectElement>('edCategory').value = d.category;
    $('edVideoName').textContent = d.video ? `${d.videoName} (${fmt(d.videoDurationMs)})` : 'none';
    $('edBackingName').textContent = d.backingName || 'none: voices will be heard';
    $('edGuideName').textContent = d.guideName || 'none';
    $('edEmpty').hidden = !!d.video;
    for (const id of ['edSubs', 'edTrimBtn', 'edTest', 'edSave', 'edExport', 'edBacking', 'edGuide']) $<HTMLButtonElement>(id).disabled = !d.video;
    this.renderInspector();
    this.renderCharacters();
    this.tl.draw();
  }

  private renderInspector(): void {
    const l = this.line;
    const d = this.d;
    const box = $('edInspector');
    if (!l) {
      box.replaceChildren(
        h('h3', {}, 'Line'),
        h('p', { class: 'muted' }, d.video ? 'Select a line on the timeline, double-click a lane, or press N to add one at the playhead.' : 'Import a video to start.'),
        h('p', { class: 'muted' }, `${d.lines.length} line(s) · ${d.characters.length} character(s)`),
      );
      return;
    }
    const fx = (type: Effect['type']) => l.effects?.find((e) => e.type === type);
    const toggleFx = (type: 'robot' | 'echo', on: boolean) => {
      l.effects = (l.effects ?? []).filter((e) => e.type !== type);
      if (on) l.effects.push({ type });
      this.commit();
    };
    const timeInput = (id: string, key: 'startMs' | 'endMs') =>
      h('input', {
        id,
        type: 'number',
        step: 0.01,
        min: 0,
        value: (l[key] / 1000).toFixed(2),
        onchange: (e: Event) => {
          const v = Math.round(Number((e.target as HTMLInputElement).value) * 1000);
          const nextStart = key === 'startMs' ? v : l.startMs;
          const nextEnd = key === 'endMs' ? v : l.endMs;
          if (!(nextStart >= 0 && nextEnd <= d.durationMs && nextEnd - nextStart >= 150)) {
            this.status('Times must stay inside the clip, with the end at least 0.15 s after the start.');
            return this.renderInspector();
          }
          l[key] = v;
          this.commit();
        },
      });
    const pitch = fx('pitch');
    box.replaceChildren(
      h('h3', {}, 'Line'),
      h('textarea', {
        id: 'edLineText',
        rows: 2,
        maxLength: 500,
        value: textOf(l),
        oninput: (e: Event) => ((l.text = { [d.language]: (e.target as HTMLTextAreaElement).value }), this.tl.draw()),
        onchange: () => this.commit(),
      }),
      h(
        'label',
        {},
        'Character ',
        h(
          'select',
          { onchange: (e: Event) => ((l.characterId = (e.target as HTMLSelectElement).value), this.commit()) },
          d.characters.map((c) => h('option', { value: c.id, selected: c.id === l.characterId }, c.name)),
        ),
      ),
      h('div', { class: 'row' }, h('label', {}, 'Start ', timeInput('edStart', 'startMs'), ' s'), h('label', {}, 'End ', timeInput('edEnd', 'endMs'), ' s')),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'small', title: '[', onclick: () => this.setEdge('start') }, 'Start ← playhead'),
        h('button', { class: 'small', title: ']', onclick: () => this.setEdge('end') }, 'End ← playhead'),
        h('button', { class: 'small', onclick: () => this.playLine(l) }, '▶ Line'),
        h('button', { class: 'small', title: 'Delete', onclick: () => this.deleteLine() }, 'Delete'),
      ),
      h(
        'div',
        { class: 'row fx' },
        h('label', {}, h('input', { type: 'checkbox', checked: !!fx('robot'), onchange: (e: Event) => toggleFx('robot', (e.target as HTMLInputElement).checked) }), ' Robot'),
        h('label', {}, h('input', { type: 'checkbox', checked: !!fx('echo'), onchange: (e: Event) => toggleFx('echo', (e.target as HTMLInputElement).checked) }), ' Echo'),
        h(
          'label',
          { title: 'Stored in the clip; applied once pitch shifting is built' },
          'Pitch ',
          h('input', {
            type: 'number',
            min: -12,
            max: 12,
            step: 1,
            value: pitch && pitch.type === 'pitch' ? pitch.semitones : 0,
            onchange: (e: Event) => {
              const st = Math.max(-12, Math.min(12, Math.round(Number((e.target as HTMLInputElement).value) || 0)));
              l.effects = (l.effects ?? []).filter((x) => x.type !== 'pitch');
              if (st) l.effects.push({ type: 'pitch', semitones: st });
              this.commit();
            },
          }),
          ' st',
        ),
      ),
    );
  }

  private renderCharacters(): void {
    const box = $('edChars');
    box.replaceChildren(
      ...this.d.characters.map((c) => {
        const canvas = h('canvas', { width: 44, height: 44, class: 'ed-portrait' });
        void this.drawPortrait(canvas, c);
        const count = this.d.lines.filter((l) => l.characterId === c.id).length;
        return h(
          'div',
          { class: 'ed-char' },
          canvas,
          h(
            'div',
            { class: 'ed-char-main' },
            h('input', {
              value: c.name,
              maxLength: 40,
              oninput: (e: Event) => ((c.name = (e.target as HTMLInputElement).value), this.tl.draw()),
              onchange: () => this.commit(),
            }),
            h('span', { class: 'muted' }, `${count} line(s)`),
          ),
          h('input', { type: 'color', value: c.color ?? '#888888', title: 'Colour', onchange: (e: Event) => ((c.color = (e.target as HTMLInputElement).value), this.commit()) }),
          h(
            'button',
            {
              class: 'small',
              title: 'Pause on a frame, then click a face in the video',
              disabled: !this.d.video,
              onclick: () => {
                this.video.pause();
                this.grabbing = c.id;
                $('edGrabHint').hidden = false;
              },
            },
            'Grab',
          ),
          h('button', { class: 'small', title: 'Remove character', onclick: () => this.removeCharacter(c) }, '✕'),
        );
      }),
    );
    $<HTMLButtonElement>('edAddChar').disabled = this.d.characters.length >= LIMITS.maxCharacters;
  }
}
