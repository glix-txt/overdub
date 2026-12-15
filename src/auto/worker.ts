/// <reference lib="webworker" />
// Auto-import worker: voice/music separation, speech detection, transcription and speaker grouping.
// All models run in this tab (WebGPU when available) and are cached by the browser after the first download.

import { env, pipeline, AutoProcessor, AutoModel, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import * as ort from 'onnxruntime-web/webgpu';
import { DemucsProcessor } from 'demucs-web';
import { clusterAverage, cosine, findSpeech, normalize, resample, type Segment } from './cluster';

declare const self: DedicatedWorkerGlobalScope;

export type WorkerIn =
  | { kind: 'run'; left: Float32Array; right: Float32Array; sampleRate: number; maxSpeakers: number };

export interface AutoLine {
  start: number;
  end: number;
  text: string;
  speaker: number;
}

export type WorkerOut =
  | { kind: 'progress'; stage: string; fraction: number; detail?: string }
  | { kind: 'done'; vocals: [Float32Array, Float32Array]; backing: [Float32Array, Float32Array]; lines: AutoLine[]; speakers: number; device: string; embeddings: Float32Array[] }
  | { kind: 'error'; message: string };

const post = (m: WorkerOut, transfer: Transferable[] = []) => self.postMessage(m, transfer);
const progress = (stage: string, fraction: number, detail?: string) => post({ kind: 'progress', stage, fraction, detail });

const DEMUCS_FP16 = 'https://huggingface.co/kreiners/htdemucs-fp16-web-onnx/resolve/main/htdemucs_fp16.onnx';
const DEMUCS_FP32 = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';
const WHISPER = 'onnx-community/whisper-base';
// WeSpeaker ResNet34 (the embedding model pyannote uses), 26 MB. WavLM-SV could not tell a man from a woman on film audio.
const SPEAKER = 'onnx-community/wespeaker-voxceleb-resnet34-LM';
const MODEL_CACHE = 'overdub-models-v1';

env.allowLocalModels = false;

async function gpuInfo(): Promise<{ webgpu: boolean; f16: boolean }> {
  const gpu = (self.navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
  const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
  return { webgpu: !!adapter, f16: !!adapter?.features.has('shader-f16') };
}

/** Downloads a model once and keeps it in Cache Storage. */
async function cachedModel(url: string, label: string, from: number, to: number): Promise<ArrayBuffer> {
  const cache = await caches.open(MODEL_CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Couldn't download the ${label} model (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  const parts: Uint8Array[] = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) progress(`Downloading the ${label} model (first time only)`, from + ((to - from) * got) / total, `${(got / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB`);
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) buf.set(p, (o += p.length) - p.length);
  await cache.put(url, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } }));
  return buf.buffer;
}

function hfProgress(label: string, from: number, to: number) {
  // Cached models also report progress; only a load that takes a while is a real download.
  const started = performance.now();
  return (p: { status: string; loaded?: number; total?: number }) => {
    if (performance.now() - started < 1500) return;
    if (p.status !== 'progress_total' || !p.total) return;
    const a = p.loaded ?? 0, b = p.total;
    // Cached files report instantly; only show a download when there is one.
    if (a > 1e6 && a < b) progress(`Downloading the ${label} model (first time only)`, from + ((to - from) * a) / b, `${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} MB`);
  };
}

async function run(msg: Extract<WorkerIn, { kind: 'run' }>) {
  const { webgpu, f16 } = await gpuInfo();
  const device = webgpu ? 'webgpu' : 'wasm';
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;

  // 1. Separate voices from music and effects.
  const useF16 = webgpu && f16;
  const model = await cachedModel(useF16 ? DEMUCS_FP16 : DEMUCS_FP32, 'voice separation', 0, 0.12);
  progress('Separating voices from music', 0.12);
  const demucs = new DemucsProcessor({
    ort,
    sessionOptions: { executionProviders: webgpu ? ['webgpu', 'wasm'] : ['wasm'] },
    onProgress: (p) => progress('Separating voices from music', 0.12 + 0.43 * Math.min(1, p.progress), `part ${p.currentSegment} of ${p.totalSegments}`),
  });
  await demucs.loadModel(model);
  const { left, right } = msg;
  const stems = await demucs.separate(left, right);
  const vocals: [Float32Array, Float32Array] = [stems.vocals.left, stems.vocals.right];
  const n = left.length;
  const backing: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    backing[0][i] = left[i] - (vocals[0][i] ?? 0);
    backing[1][i] = right[i] - (vocals[1][i] ?? 0);
  }
  (demucs as unknown as { session?: { release?: () => Promise<void> } }).session?.release?.();

  // 2. Find speech in the voice track.
  progress('Finding speech', 0.56);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = (vocals[0][i] + vocals[1][i]) / 2;
  const v16 = resample(mono, msg.sampleRate, 16000);
  let segs: Segment[] = findSpeech(v16, 16000);
  if (!segs.length) throw new Error('No speech was found in this video.');
  const cut = (s: Segment, pad = 0) => v16.slice(Math.max(0, Math.round((s.start - pad) * 16000)), Math.min(v16.length, Math.round((s.end + pad) * 16000)));

  // 3. Write down what each segment says.
  const asr = (await pipeline('automatic-speech-recognition', WHISPER, {
    device,
    dtype: webgpu ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8',
    progress_callback: hfProgress('speech', 0.56, 0.66),
  } as Record<string, unknown>)) as AutomaticSpeechRecognitionPipeline;
  // Each speech run is transcribed with Whisper's sentence timings, so a quick exchange between two
  // people becomes separate sentences that can each get their own voice.
  const pieces: { start: number; end: number; text: string }[] = [];
  for (let i = 0; i < segs.length; i++) {
    progress('Writing down the lines', 0.66 + (0.2 * i) / segs.length, `${i + 1} of ${segs.length}`);
    const s = segs[i], from = Math.max(0, s.start - 0.15);
    const out = (await asr(cut(s, 0.15), { task: 'transcribe', return_timestamps: true } as Record<string, unknown>)) as {
      text: string;
      chunks?: { text: string; timestamp: [number | null, number | null] }[];
    };
    const chunks = (out.chunks ?? []).filter((c) => c.text.trim());
    const timed = chunks.length > 1 && chunks.every((c) => c.timestamp[0] !== null);
    if (!timed) {
      pieces.push({ start: s.start, end: s.end, text: out.text.trim() });
      continue;
    }
    chunks.forEach((c, k) => {
      const a = Math.max(s.start, from + (c.timestamp[0] ?? 0));
      const b = Math.min(s.end, k === chunks.length - 1 ? s.end : from + (c.timestamp[1] ?? c.timestamp[0]! + 1));
      if (b - a >= 0.2) pieces.push({ start: a, end: b, text: c.text.trim() });
    });
  }
  await asr.dispose();

  // Drop what Whisper invents over noise: stock filler, lone letters, stutters, and anything far
  // quieter than the clip's real dialogue.
  const level = (p: { start: number; end: number }) => {
    const x = cut(p);
    let e = 0;
    for (const v of x) e += v * v;
    return 10 * Math.log10(e / Math.max(1, x.length) + 1e-12);
  };
  const levels = pieces.map(level);
  const loud = [...levels].sort((a, b) => b - a)[Math.floor(levels.length * 0.3)] ?? 0;
  const kept = pieces.filter((p, i) => !isFiller(p.text) && levels[i] > loud - 18);
  if (!kept.length) throw new Error('No words were recognised in this video.');

  // 4. Group sentences by voice.
  progress('Working out who says what', 0.87);
  const processor = await AutoProcessor.from_pretrained(SPEAKER);
  const spk = await loadSpeakerModel(webgpu);
  const embs: Float32Array[] = [];
  for (let i = 0; i < kept.length; i++) {
    progress('Working out who says what', 0.92 + (0.07 * i) / kept.length);
    // No padding: around short sentences it mostly adds the other speaker's voice.
    const out = (await spk(await processor(cut(kept[i])))) as Record<string, { data: Float32Array }>;
    embs.push(normalize(Float32Array.from(out.last_hidden_state.data)));
  }
  await spk.dispose();
  const labels = clusterSpeakers(kept, embs, msg.maxSpeakers);
  const speakers = Math.max(...labels) + 1;

  // Join consecutive sentences by the same voice into one line, up to 7 s.
  const lines: AutoLine[] = [];
  kept.forEach((p, i) => {
    const last = lines.at(-1);
    if (last && last.speaker === labels[i] && p.start - last.end < 0.4 && p.end - last.start <= 7) {
      last.end = p.end;
      last.text = `${last.text} ${p.text}`;
    } else lines.push({ start: p.start, end: p.end, text: p.text, speaker: labels[i] });
  });
  post({ kind: 'done', vocals, backing, lines, speakers, device, embeddings: embs }, [vocals[0].buffer, vocals[1].buffer, backing[0].buffer, backing[1].buffer]);
}

const FILLER = new Set(['you', 'music', 'applause', 'laughter', 'i', 'thank you', 'thanks', 'thanks for watching', 'thank you for watching', 'bye', 'so', 'oh', 'uh', 'um', 'hmm', 'okay', 'the end', 'subtitles by the amara.org community']);

/** True for text Whisper typically produces from noise rather than speech. */
export function isFiller(text: string): boolean {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!t || FILLER.has(t)) return true;
  if (/^[(\[♪*]/.test(text.trim())) return true; // [music], (laughs), ♪
  const words = t.split(' ');
  if (words.every((w) => w.length <= 1)) return true; // "S S S"
  return words.length >= 3 && new Set(words).size === 1; // "you you you"
}

async function loadSpeakerModel(webgpu: boolean) {
  const progress_callback = hfProgress('speaker', 0.87, 0.92);
  if (webgpu) {
    try {
      return await AutoModel.from_pretrained(SPEAKER, { device: 'webgpu', dtype: 'fp32', progress_callback } as Record<string, unknown>);
    } catch (e) {
      console.warn('Speaker model on WebGPU failed, using CPU:', e);
    }
  }
  return AutoModel.from_pretrained(SPEAKER, { device: 'wasm', dtype: 'fp32', progress_callback } as Record<string, unknown>);
}

/** Groups lines by voice: the longer sentences are clustered, then short ones join the nearest voice. */
function clusterSpeakers(segs: { start: number; end: number }[], embs: Float32Array[], max: number): number[] {
  const n = embs.length;
  if (n < 2) return embs.map(() => 0);
  const long = segs.map((s, i) => (s.end - s.start >= 0.9 ? i : -1)).filter((i) => i >= 0);
  const base = long.length >= 2 ? long : segs.map((_, i) => i);
  const baseLabels = clusterAverage(base.map((i) => embs[i]), SPEAKER_SIM, max);
  const labels = new Array<number>(n).fill(-1);
  base.forEach((i, j) => (labels[i] = baseLabels[j]));
  // A "voice" made of one short line is usually a mistake: fold it into its nearest voice.
  const k0 = Math.max(...baseLabels) + 1;
  for (let c = 0; c < k0 && k0 > 1; c++) {
    const members = labels.map((l, i) => (l === c ? i : -1)).filter((i) => i >= 0);
    if (members.length === 1 && segs[members[0]].end - segs[members[0]].start < 1.5) labels[members[0]] = -1;
  }
  const centroids = new Map<number, Float32Array>();
  labels.forEach((l, i) => {
    if (l < 0) return;
    const m = centroids.get(l) ?? new Float32Array(embs[0].length);
    embs[i].forEach((x, d) => (m[d] += x));
    centroids.set(l, m);
  });
  if (!centroids.size) return embs.map(() => 0);
  for (const [l, m] of centroids) centroids.set(l, normalize(m));
  labels.forEach((l, i) => {
    if (l >= 0) return;
    let best = 0, bs = -Infinity;
    for (const [c, m] of centroids) {
      const s = cosine(m, embs[i]);
      if (s > bs) [bs, best] = [s, c];
    }
    labels[i] = best;
  });
  // Renumber by first appearance.
  const order = new Map<number, number>();
  return labels.map((l) => (order.has(l) ? order.get(l)! : (order.set(l, order.size), order.size - 1)));
}

/**
 * Mean cosine similarity of WeSpeaker embeddings above which two groups are one voice.
 * Measured: Tears of Steel argument correct for 0.15–0.3, three-voice TTS test for 0.25–0.3.
 */
const SPEAKER_SIM = 0.28;

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  run(e.data).catch((err: unknown) => post({ kind: 'error', message: err instanceof Error ? err.message : String(err) }));
};
