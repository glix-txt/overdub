// A playable clip: manifest + decoded audio + picture. Clip folders are untrusted input
// (they arrive from other players and, later, the Workshop), so everything is validated
// and nothing in a pack is ever executed.

import { CATEGORIES, type Character, type ClipManifest, type Effect, type Line } from './clip';
import { demoClip, drawPortrait as drawDemoPortrait, drawScene, renderBacking } from './demoClip';

export interface ClipMedia {
  /** Draw/seek the picture to clip time `tMs`. `playing` keeps video running instead of seeking each frame. */
  render(tMs: number, playing: boolean): void;
  drawPortrait(canvas: HTMLCanvasElement, ch: Character): void;
  show(): void;
  dispose(): void;
}

export interface ClipBundle {
  manifest: ClipManifest;
  /** Every file of the clip by relative path, clip.json included (empty for the built-in demo). */
  files: Map<string, Blob>;
  backing: AudioBuffer;
  guide: AudioBuffer | null;
  media: ClipMedia;
  /** SHA-256 over clip.json and every referenced file; all players must match it. */
  hash: string;
  custom: boolean;
  warnings: string[];
}

export interface StageEls {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
}

export class ClipError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join(' '));
  }
}

export const LIMITS = {
  manifest: 1 << 20,
  video: 300 << 20,
  audio: 60 << 20,
  image: 2 << 20,
  total: 420 << 20,
  maxDurationMs: 150_000,
  maxCharacters: 8,
  maxLines: 400,
};

const EXT: Record<'video' | 'audio' | 'image', Record<string, string>> = {
  video: { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm' },
  audio: { ogg: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac', webm: 'audio/webm' },
  image: { webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' },
};

const PALETTE = ['#2a9d8f', '#e07a3f', '#8e7cc3', '#e9c46a', '#d1495b', '#3d8bd4', '#6aa84f', '#c27ba0'];

// ---------- hashing ----------

export async function sha256Hex(parts: (ArrayBuffer | Uint8Array)[]): Promise<string> {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p instanceof Uint8Array ? p : new Uint8Array(p), o);
    o += p.byteLength;
  }
  const digest = await crypto.subtle.digest('SHA-256', all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashFiles(files: Map<string, Blob>): Promise<string> {
  const enc = new TextEncoder();
  const parts: (ArrayBuffer | Uint8Array)[] = [];
  for (const path of [...files.keys()].sort()) {
    parts.push(enc.encode(`${path}\n${files.get(path)!.size}\n`), await files.get(path)!.arrayBuffer());
  }
  return sha256Hex(parts);
}

// ---------- validation ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const ID_RE = /^[\w-]{1,64}$/;

function extOf(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1).toLowerCase();
}

/** Relative path inside the pack: no traversal, no absolute paths, no odd characters. */
function checkPath(path: unknown, kind: keyof typeof EXT, files: Map<string, Blob>, problems: string[], field: string): string | undefined {
  if (!isStr(path)) {
    problems.push(`${field} must be a file name.`);
    return;
  }
  if (!/^[\w\-. /]+$/.test(path) || path.startsWith('/') || path.split('/').some((seg) => seg === '..' || seg === '')) {
    problems.push(`${field} "${path}" is not a safe relative path.`);
    return;
  }
  if (!(extOf(path) in EXT[kind])) {
    problems.push(`${field} "${path}" must be one of: ${Object.keys(EXT[kind]).join(', ')}.`);
    return;
  }
  const blob = files.get(path);
  if (!blob) {
    problems.push(`${field} "${path}" is missing from the folder.`);
    return;
  }
  const limit = kind === 'video' ? LIMITS.video : kind === 'audio' ? LIMITS.audio : LIMITS.image;
  if (blob.size > limit) problems.push(`${field} "${path}" is larger than ${limit >> 20} MB.`);
  return path;
}

function checkEffects(raw: unknown, problems: string[], where: string): Effect[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) {
    problems.push(`${where}: effects must be a list of at most 8.`);
    return undefined;
  }
  const out: Effect[] = [];
  for (const e of raw) {
    if (!isObj(e)) continue;
    if (e.type === 'pitch' && isNum(e.semitones) && Math.abs(e.semitones) <= 12) out.push({ type: 'pitch', semitones: e.semitones });
    else if (e.type === 'robot') out.push({ type: 'robot', hz: isNum(e.hz) ? Math.min(400, Math.max(10, e.hz)) : undefined });
    else if (e.type === 'echo')
      out.push({
        type: 'echo',
        delayMs: isNum(e.delayMs) ? Math.min(1000, Math.max(20, e.delayMs)) : undefined,
        feedback: isNum(e.feedback) ? Math.min(0.8, Math.max(0, e.feedback)) : undefined,
      });
    else problems.push(`${where}: unknown or invalid effect ${JSON.stringify(e).slice(0, 60)}.`);
  }
  return out;
}

/** Builds a clean manifest from untrusted JSON, copying only known fields. */
export function validateManifest(raw: unknown, files: Map<string, Blob>): { manifest?: ClipManifest; problems: string[] } {
  const p: string[] = [];
  if (!isObj(raw)) return { problems: ['clip.json must contain a JSON object.'] };
  if (raw.formatVersion !== 1) p.push('formatVersion must be 1.');
  if (!isStr(raw.id, 64) || !ID_RE.test(raw.id)) p.push('id must be a short identifier (letters, digits, - and _).');
  if (!isStr(raw.title, 120)) p.push('title is required (up to 120 characters).');
  const language = isStr(raw.language, 12) ? raw.language : 'en';
  const ageRating = raw.ageRating === 'mature' || raw.ageRating === 'teen' ? raw.ageRating : 'everyone';
  const durationMs = raw.durationMs;
  if (!isNum(durationMs) || durationMs <= 0 || durationMs > LIMITS.maxDurationMs) p.push(`durationMs must be between 1 and ${LIMITS.maxDurationMs}.`);
  const dur = isNum(durationMs) ? durationMs : 0;
  const sourceStartMs = raw.sourceStartMs === undefined ? 0 : raw.sourceStartMs;
  if (!isNum(sourceStartMs) || sourceStartMs < 0 || sourceStartMs > 3_600_000) p.push('sourceStartMs must be between 0 and 3600000.');
  const category = (CATEGORIES as readonly unknown[]).includes(raw.category) ? (raw.category as string) : undefined;
  const credit = typeof raw.credit === 'string' && raw.credit.trim() ? raw.credit.trim().slice(0, 200) : undefined;

  const video = checkPath(raw.video, 'video', files, p, 'video');
  const backing = raw.backing === undefined ? undefined : checkPath(raw.backing, 'audio', files, p, 'backing');
  const guide = raw.guide === undefined ? undefined : checkPath(raw.guide, 'audio', files, p, 'guide');

  const characters: Character[] = [];
  if (!Array.isArray(raw.characters) || raw.characters.length === 0 || raw.characters.length > LIMITS.maxCharacters) {
    p.push(`characters must list 1 to ${LIMITS.maxCharacters} characters.`);
  } else {
    raw.characters.forEach((c, i) => {
      if (!isObj(c) || !isStr(c.id, 64) || !ID_RE.test(c.id) || !isStr(c.name, 40)) {
        p.push(`characters[${i}] needs an id and a name.`);
        return;
      }
      if (characters.some((x) => x.id === c.id)) p.push(`Character id "${c.id}" is used twice.`);
      const portrait = c.portrait === undefined ? undefined : checkPath(c.portrait, 'image', files, p, `characters[${i}].portrait`);
      const color = typeof c.color === 'string' && /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : PALETTE[i % PALETTE.length];
      characters.push({ id: c.id, name: c.name, portrait, color });
    });
  }

  const lines: Line[] = [];
  if (!Array.isArray(raw.lines) || raw.lines.length === 0 || raw.lines.length > LIMITS.maxLines) {
    p.push(`lines must list 1 to ${LIMITS.maxLines} lines.`);
  } else {
    raw.lines.forEach((l, i) => {
      const where = `lines[${i}]`;
      if (!isObj(l) || !isStr(l.id, 64) || !ID_RE.test(l.id)) return void p.push(`${where} needs an id.`);
      if (lines.some((x) => x.id === l.id)) p.push(`Line id "${l.id}" is used twice.`);
      if (!characters.some((c) => c.id === l.characterId)) p.push(`${where} names an unknown character.`);
      if (!isNum(l.startMs) || !isNum(l.endMs) || l.startMs < 0 || l.endMs <= l.startMs || l.endMs > dur)
        return void p.push(`${where} needs 0 ≤ startMs < endMs ≤ durationMs.`);
      if (!isObj(l.text) || !Object.values(l.text).some((t) => isStr(t, 500))) return void p.push(`${where} needs text.`);
      const text: Record<string, string> = {};
      for (const [k, v] of Object.entries(l.text)) if (isStr(k, 12) && isStr(v, 500)) text[k] = v;
      lines.push({ id: l.id, characterId: String(l.characterId), startMs: l.startMs, endMs: l.endMs, text, effects: checkEffects(l.effects, p, where) });
    });
    lines.sort((a, b) => a.startMs - b.startMs);
  }

  if (p.length) return { problems: p };
  return {
    problems: [],
    manifest: {
      formatVersion: 1,
      id: raw.id as string,
      title: raw.title as string,
      language,
      ageRating,
      durationMs: dur,
      sourceStartMs: sourceStartMs as number,
      category,
      credit,
      video,
      backing,
      guide,
      characters,
      lines,
    },
  };
}

// ---------- media ----------

class ProceduralMedia implements ClipMedia {
  private g: CanvasRenderingContext2D;
  constructor(private els: StageEls) {
    this.g = els.canvas.getContext('2d')!;
  }
  render(tMs: number): void {
    drawScene(this.g, demoClip, Math.max(0, tMs));
  }
  drawPortrait(canvas: HTMLCanvasElement, ch: Character): void {
    drawDemoPortrait(canvas, ch);
  }
  show(): void {
    this.els.canvas.hidden = false;
  }
  dispose(): void {}
}

class VideoMedia implements ClipMedia {
  constructor(
    private els: StageEls,
    private video: HTMLVideoElement,
    private url: string,
    private portraits: Map<string, ImageBitmap>,
    private offsetSec: number,
  ) {}

  render(tMs: number, playing: boolean): void {
    const v = this.video;
    if (v.readyState < 1) return;
    const target = Math.min(this.offsetSec + Math.max(0, tMs / 1000), v.duration || Infinity);
    // Before the scheduled start (premiere countdown, record run-up) hold the first frame instead of running early.
    if (!playing || tMs < 0) {
      if (!v.paused) v.pause();
      v.playbackRate = 1;
      if (!v.seeking && Math.abs(v.currentTime - target) > 0.04) v.currentTime = target;
      return;
    }
    if (v.paused) {
      v.currentTime = target;
      void v.play().catch(() => {});
      return;
    }
    // The audio clock is the master: nudge the playback rate for small drift, seek for large drift.
    const drift = v.currentTime - target;
    if (Math.abs(drift) > 0.3) {
      v.currentTime = target;
      v.playbackRate = 1;
    } else {
      v.playbackRate = Math.min(1.1, Math.max(0.9, 1 - drift * 2));
    }
  }

  drawPortrait(canvas: HTMLCanvasElement, ch: Character): void {
    const g = canvas.getContext('2d')!;
    const { width: w, height: h } = canvas;
    g.clearRect(0, 0, w, h);
    g.save();
    g.beginPath();
    g.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
    g.clip();
    const img = this.portraits.get(ch.id);
    if (img) {
      const s = Math.max(w / img.width, h / img.height);
      g.drawImage(img, (w - img.width * s) / 2, (h - img.height * s) / 2, img.width * s, img.height * s);
    } else {
      g.fillStyle = ch.color ?? '#555';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#fff';
      g.font = `600 ${Math.round(h * 0.5)}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(ch.name.slice(0, 1).toUpperCase(), w / 2, h / 2 + 1);
    }
    g.restore();
  }

  show(): void {
    this.els.canvas.hidden = true;
    this.els.container.prepend(this.video);
  }

  dispose(): void {
    this.video.pause();
    this.video.remove();
    this.video.removeAttribute('src');
    this.video.load();
    URL.revokeObjectURL(this.url);
    this.els.canvas.hidden = false;
  }
}

function loadVideo(video: HTMLVideoElement, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The video took too long to open.')), 20000);
    video.onloadeddata = () => {
      clearTimeout(timer);
      resolve();
    };
    video.onerror = () => {
      clearTimeout(timer);
      reject(new Error('This system cannot decode the video. Use H.264 MP4 or VP9 WebM.'));
    };
    video.src = url;
  });
}

async function decodeAudio(ctx: BaseAudioContext, blob: Blob, what: string): Promise<AudioBuffer> {
  try {
    return await ctx.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new ClipError([`Could not decode the ${what} audio.`]);
  }
}

/** The part of `buf` from startMs, durationMs long, so clip time 0 is the buffer's first sample. */
function sliceBuffer(ctx: BaseAudioContext, buf: AudioBuffer, startMs: number, durationMs: number): AudioBuffer {
  const sr = buf.sampleRate;
  const from = Math.min(buf.length, Math.round((startMs / 1000) * sr));
  const len = Math.max(1, Math.min(buf.length - from, Math.round((durationMs / 1000) * sr)));
  const out = ctx.createBuffer(buf.numberOfChannels, len, sr);
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(from, from + len), c);
  return out;
}

export const VIDEO_EXT = EXT.video;
export const AUDIO_EXT = EXT.audio;

// ---------- loading ----------

export async function demoBundle(ctx: BaseAudioContext, els: StageEls): Promise<ClipBundle> {
  const backing = await renderBacking(ctx.sampleRate, demoClip.durationMs);
  const hash = await sha256Hex([new TextEncoder().encode(JSON.stringify(demoClip))]);
  return { manifest: demoClip, files: new Map(), backing, guide: null, media: new ProceduralMedia(els), hash, custom: false, warnings: [] };
}

/** Turns a folder picked with <input webkitdirectory> into a path → file map, dropping the top folder name. */
export function filesFromFolder(list: FileList): Map<string, Blob> {
  const out = new Map<string, Blob>();
  for (const f of list) {
    const rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name;
    out.set(rel, f);
  }
  return out;
}

export async function loadClipFolder(ctx: BaseAudioContext, all: Map<string, Blob>, els: StageEls): Promise<ClipBundle> {
  const mf = all.get('clip.json');
  if (!mf) throw new ClipError(['No clip.json at the top of the folder.']);
  if (mf.size > LIMITS.manifest) throw new ClipError(['clip.json is too large.']);
  let raw: unknown;
  try {
    raw = JSON.parse(await mf.text());
  } catch {
    throw new ClipError(['clip.json is not valid JSON.']);
  }
  const { manifest, problems } = validateManifest(raw, all);
  if (!manifest) throw new ClipError(problems);

  // Keep only what the manifest references: that is what gets hashed and sent to other players.
  const files = new Map<string, Blob>([['clip.json', mf]]);
  for (const p of [manifest.video, manifest.backing, manifest.guide, ...manifest.characters.map((c) => c.portrait)]) if (p) files.set(p, all.get(p)!);
  const total = [...files.values()].reduce((n, b) => n + b.size, 0);
  if (total > LIMITS.total) throw new ClipError([`The clip is larger than ${LIMITS.total >> 20} MB.`]);

  const warnings: string[] = [];
  const videoBlob = files.get(manifest.video!)!;
  const mime = EXT.video[extOf(manifest.video!)];
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  if (!video.canPlayType(mime)) throw new ClipError([`This system cannot play ${mime} video.`]);
  const url = URL.createObjectURL(new Blob([videoBlob], { type: mime }));
  try {
    await loadVideo(video, url);
  } catch (e) {
    URL.revokeObjectURL(url);
    throw new ClipError([(e as Error).message]);
  }
  const startMs = manifest.sourceStartMs ?? 0;
  if (video.duration * 1000 < startMs + manifest.durationMs - 500) {
    URL.revokeObjectURL(url);
    throw new ClipError([`The video is ${video.duration.toFixed(1)} s long, too short for the clip's ${((startMs + manifest.durationMs) / 1000).toFixed(1)} s.`]);
  }

  let backing: AudioBuffer;
  if (manifest.backing) backing = await decodeAudio(ctx, files.get(manifest.backing)!, 'backing');
  else {
    warnings.push('No backing track: the original voices will be heard under yours.');
    backing = await decodeAudio(ctx, videoBlob, "video's");
  }
  let guide = manifest.guide ? await decodeAudio(ctx, files.get(manifest.guide)!, 'guide') : null;
  if (startMs > 0) {
    backing = sliceBuffer(ctx, backing, startMs, manifest.durationMs);
    if (guide) guide = sliceBuffer(ctx, guide, startMs, manifest.durationMs);
  }

  const portraits = new Map<string, ImageBitmap>();
  for (const c of manifest.characters) {
    if (!c.portrait) continue;
    try {
      portraits.set(c.id, await createImageBitmap(files.get(c.portrait)!, { resizeWidth: 128, resizeHeight: 128, resizeQuality: 'high' }));
    } catch {
      warnings.push(`Portrait for ${c.name} could not be read.`);
    }
  }

  return {
    manifest,
    files,
    backing,
    guide,
    media: new VideoMedia(els, video, url, portraits, startMs / 1000),
    hash: await hashFiles(files),
    custom: true,
    warnings,
  };
}
