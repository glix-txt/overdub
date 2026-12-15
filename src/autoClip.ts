// One-step import: any video with talking becomes a playable clip, entirely in this browser tab.
//
//   video file ─▶ decode sound (Web Audio) ─▶ worker: Demucs separation, speech detection,
//   Whisper text, WavLM speaker grouping ─▶ faces found in frames (MediaPipe) ─▶ clip.json + files

import { FaceDetector, FilesetResolver } from '@mediapipe/tasks-vision';
import { LIMITS, VIDEO_EXT } from './clipBundle';
import type { ClipManifest } from './clip';
import { encodeWav } from './wav';
import { clusterAverage } from './auto/cluster';
import { loadFaceEmbedder, SAME_FACE } from './auto/faces';
import type { AutoLine, WorkerIn, WorkerOut } from './auto/worker';

export interface AutoClipResult {
  files: Map<string, Blob>;
  notes: string[];
}

export class UnsupportedVideo extends Error {}

const SR = 44100;
const MAX_CLIP_S = LIMITS.maxDurationMs / 1000;
const PALETTE = ['#2a9d8f', '#e07a3f', '#8e7cc3', '#e9c46a', '#d1495b', '#3d8bd4', '#6aa84f', '#c27ba0'];
// Containers the stage can play. MOV is the same ISO format as MP4, so it is stored as .mp4.
const ACCEPT: Record<string, string> = { mp4: 'mp4', m4v: 'm4v', webm: 'webm', mov: 'mp4' };
const MEDIAPIPE_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

type Progress = (stage: string, fraction: number, detail?: string) => void;

export async function autoCreateClip(original: File, onProgress: Progress): Promise<AutoClipResult> {
  const notes: string[] = [];
  const title = original.name.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').trim().slice(0, 120) || 'Imported clip';
  let file = original;
  const ext = () => file.name.split('.').pop()?.toLowerCase() ?? '';

  onProgress('Reading the video', 0);
  let video = ACCEPT[ext()] ? await openVideo(file).catch(() => null) : null;
  // Cut (without re-encoding) when the video is too long or big to share, or in a container the stage can't play.
  if (!video || video.duration > MAX_CLIP_S + 1 || file.size > LIMITS.video) {
    const longer = video && video.duration > MAX_CLIP_S + 1 ? video.duration : 0;
    if (video) URL.revokeObjectURL(video.src);
    const { cutVideo } = await import('./auto/cut');
    file = await cutVideo(file, MAX_CLIP_S, (f) => onProgress(longer ? 'Cutting out the first 2:30' : 'Preparing the video', f));
    if (file.size > LIMITS.video) throw new UnsupportedVideo(`Even 2:30 of this video is ${(file.size / 1e6).toFixed(0)} MB, over the ${(LIMITS.video / 1e6).toFixed(0)} MB limit. Use a lower resolution copy.`);
    video = await openVideo(file);
    if (longer) notes.push(`The video is ${(longer / 60).toFixed(1)} min long, so the clip uses its first 2:30.`);
  }
  const stored = ACCEPT[ext()];
  if (!stored || !(stored in VIDEO_EXT)) throw new UnsupportedVideo(`.${ext()} videos can't be played in the browser. Use an MP4, MOV or WebM video.`);
  const dur = Math.min(video.duration, MAX_CLIP_S);

  let audio: AudioBuffer;
  try {
    audio = await new OfflineAudioContext(2, 1, SR).decodeAudioData(await file.arrayBuffer());
  } catch {
    URL.revokeObjectURL(video.src);
    throw new UnsupportedVideo("This video has no sound the browser can read, so there are no voices to dub.");
  }
  const n = Math.min(audio.length, Math.floor(dur * SR));
  const left = audio.getChannelData(0).slice(0, n);
  const right = (audio.numberOfChannels > 1 ? audio.getChannelData(1) : audio.getChannelData(0)).slice(0, n);

  const result = await runWorker({ kind: 'run', left, right, sampleRate: SR, maxSpeakers: LIMITS.maxCharacters }, onProgress);

  if (import.meta.env.DEV) Object.assign(window, { __lastAuto: { lines: result.lines, embeddings: result.embeddings } });
  onProgress('Finding faces for portraits', 0.985);
  let portraits = new Map<number, Blob>();
  try {
    portraits = await findPortraits(video, result.lines, result.speakers);
  } catch (e) {
    console.warn('Portraits skipped:', e);
  }
  URL.revokeObjectURL(video.src);

  onProgress('Packaging the clip', 1);
  const files = new Map<string, Blob>();
  files.set(`video.${stored}`, file);
  files.set('backing.wav', encodeWav(toBuffer(result.backing)));
  const voiceMono = new Float32Array(n);
  for (let i = 0; i < n; i++) voiceMono[i] = (result.vocals[0][i] + result.vocals[1][i]) / 2;
  files.set('voices.wav', encodeWav(toBuffer([voiceMono])));
  const characters: ClipManifest['characters'] = [];
  for (let s = 0; s < result.speakers; s++) {
    const id = `c${s + 1}`;
    const p = portraits.get(s);
    if (p) files.set(`portraits/${id}.webp`, p);
    characters.push({ id, name: `Character ${s + 1}`, color: PALETTE[s % PALETTE.length], portrait: p ? `portraits/${id}.webp` : undefined });
  }
  const language = guessLanguage(result.lines.map((l) => l.text).join(' '));
  const durMs = Math.floor(dur * 1000);
  const manifest = {
    formatVersion: 1,
    id: `auto-${crypto.randomUUID().slice(0, 10)}`,
    title,
    language,
    ageRating: 'everyone',
    category: 'Other',
    durationMs: durMs,
    video: `video.${stored}`,
    backing: 'backing.wav',
    guide: 'voices.wav',
    characters,
    lines: result.lines.map((l, i) => ({
      id: `l${i + 1}`,
      characterId: `c${l.speaker + 1}`,
      startMs: Math.round(l.start * 1000),
      endMs: Math.min(Math.round(l.end * 1000), durMs),
      text: { [language]: l.text.slice(0, 500) },
    })),
  };
  files.set('clip.json', new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }));
  const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  notes.push(`${plural(result.lines.length, 'line')}, ${plural(result.speakers, 'voice')}, ${plural(portraits.size, 'portrait')}.`);
  if (result.device !== 'webgpu') notes.push('This browser has no WebGPU, so the import ran on the CPU.');
  return { files, notes };
}

function toBuffer(chs: Float32Array[]): AudioBuffer {
  const b = new AudioBuffer({ numberOfChannels: chs.length, length: chs[0].length, sampleRate: SR });
  chs.forEach((c, i) => {
    const d = new Float32Array(c.length);
    for (let j = 0; j < c.length; j++) d[j] = Math.max(-1, Math.min(1, c[j]));
    b.copyToChannel(d, i);
  });
  return b;
}

function openVideo(file: File): Promise<HTMLVideoElement> {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const unplayable = () => {
      URL.revokeObjectURL(v.src);
      reject(new UnsupportedVideo("This video's picture can't be played in the browser (often H.265/HEVC). Re-save it as an H.264 MP4."));
    };
    const timer = setTimeout(unplayable, 20000);
    v.onloadeddata = async () => {
      clearTimeout(timer);
      // Browser-recorded WebM has no duration until you seek past the end.
      if (!Number.isFinite(v.duration)) {
        await new Promise<void>((r) => {
          v.ondurationchange = () => Number.isFinite(v.duration) && r();
          v.currentTime = 1e9;
        });
        v.ondurationchange = null;
      }
      resolve(v);
    };
    v.onerror = () => {
      clearTimeout(timer);
      unplayable();
    };
  });
}

type Done = Extract<WorkerOut, { kind: 'done' }>;

function runWorker(msg: WorkerIn, onProgress: Progress): Promise<Done> {
  const worker = new Worker(new URL('./auto/worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Done>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<WorkerOut>) => {
      const m = e.data;
      if (m.kind === 'progress') onProgress(m.stage, m.fraction * 0.98, m.detail);
      else if (m.kind === 'done') resolve(m);
      else reject(new Error(m.message));
    };
    worker.onerror = (e) => reject(new Error(e.message || 'The import worker crashed.'));
    worker.postMessage(msg, [msg.left.buffer, msg.right.buffer]);
  }).finally(() => worker.terminate());
}

// ---------------------------------------------------------------- portraits

interface FaceShot {
  speaker: number;
  size: number;
  alone: boolean;
  desc: Float32Array;
  crop: HTMLCanvasElement;
}

const seek = (v: HTMLVideoElement, t: number) =>
  new Promise<void>((resolve) => {
    v.onseeked = () => resolve();
    v.currentTime = t;
  });

/**
 * Samples frames while each voice talks and picks, for every voice, the face that shows up most
 * during its own lines and least during the others' (the usual shot / reverse-shot of dialogue).
 */
async function findPortraits(video: HTMLVideoElement, lines: AutoLine[], speakers: number): Promise<Map<number, Blob>> {
  const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM);
  const det = await FaceDetector.createFromOptions(vision, {
    baseOptions: { modelAssetPath: FACE_MODEL },
    runningMode: 'IMAGE',
    minDetectionConfidence: 0.6,
  });
  const embed = await loadFaceEmbedder();
  const W = Math.min(1280, video.videoWidth), H = Math.round((W * video.videoHeight) / video.videoWidth);
  const frame = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const g = frame.getContext('2d', { willReadFrequently: true })!;
  const shots: FaceShot[] = [];
  // Up to 12 of each voice's longest lines, three frames each.
  for (let s = 0; s < speakers; s++) {
    const mine = lines.filter((l) => l.speaker === s).sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 12);
    for (const l of mine)
      for (const f of [0.3, 0.55, 0.8]) {
        await seek(video, l.start + f * (l.end - l.start));
        g.drawImage(video, 0, 0, W, H);
        const faces = det.detect(frame).detections.filter((d) => d.boundingBox && d.boundingBox.height >= 0.1 * H);
        for (const d of faces) {
          const desc = await embed(frame, d.keypoints ?? []);
          if (desc) shots.push({ speaker: s, size: d.boundingBox!.height / H, alone: faces.length === 1, desc, crop: crop(frame, d.boundingBox!) });
        }
      }
  }
  det.close();
  const out = new Map<number, Blob>();
  // Group shots of the same person by face identity.
  const labels = clusterAverage(shots.map((x) => x.desc), SAME_FACE, Infinity);
  const groups: FaceShot[][] = [];
  shots.forEach((sh, i) => (groups[labels[i]] ??= []).push(sh));
  const score = (gr: FaceShot[], s: number) => {
    const mine = gr.filter((x) => x.speaker === s);
    return mine.reduce((a, x) => a + (x.alone ? 1.5 : 1) * (0.5 + x.size), 0) - 0.8 * (gr.length - mine.length);
  };
  const pairs: [number, number, number][] = [];
  groups.forEach((gr, gi) => {
    for (let s = 0; s < speakers; s++) pairs.push([score(gr, s), s, gi]);
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const used = new Set<number>();
  for (const [sc, s, gi] of pairs) {
    if (sc < 1 || out.has(s) || used.has(gi)) continue;
    const best = groups[gi].filter((x) => x.speaker === s).sort((a, b) => b.size - a.size)[0];
    const blob = await new Promise<Blob | null>((r) => best.crop.toBlob(r, 'image/webp', 0.9));
    if (blob) {
      out.set(s, blob);
      used.add(gi);
    }
  }
  return out;
}

type Box = { originX: number; originY: number; width: number; height: number };

function crop(src: HTMLCanvasElement, b: Box): HTMLCanvasElement {
  const side = Math.min(Math.max(b.width, b.height) * 2, src.width, src.height);
  const cx = b.originX + b.width / 2, cy = b.originY + b.height * 0.42;
  const x = Math.min(Math.max(0, cx - side / 2), src.width - side), y = Math.min(Math.max(0, cy - side / 2), src.height - side);
  const c = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  c.getContext('2d')!.drawImage(src, x, y, side, side, 0, 0, 256, 256);
  return c;
}

/** Best guess at the clip's language from its text (stop words or script); the editor can change it. */
function guessLanguage(text: string): string {
  if (/[぀-ヿ]/.test(text)) return 'ja';
  if (/[가-힯]/.test(text)) return 'ko';
  if (/[一-鿿]/.test(text)) return 'zh';
  if (/[Ѐ-ӿ]/.test(text)) return 'ru';
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\s]/gu, ' ')} `;
  const langs: [string, string[]][] = [
    ['en', ['the', 'and', 'you', 'is', 'that', 'what', 'it']],
    ['es', ['el', 'la', 'que', 'y', 'es', 'no', 'por', 'pero']],
    ['pt', ['o', 'que', 'não', 'é', 'você', 'uma', 'isso']],
    ['fr', ['le', 'et', 'est', 'vous', 'je', 'pas', 'les']],
    ['de', ['der', 'die', 'und', 'ist', 'nicht', 'ich', 'das']],
    ['it', ['il', 'che', 'è', 'non', 'sono', 'per', 'gli']],
  ];
  const ranked = langs.map(([l, ws]) => [l, ws.reduce((a, w) => a + t.split(` ${w} `).length - 1, 0)] as const).sort((a, b) => b[1] - a[1]);
  return ranked[0][1] > 0 ? ranked[0][0] : 'en';
}
