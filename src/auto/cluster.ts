// Small numeric helpers shared by the auto-import worker and its tests.

export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Average-linkage agglomerative clustering on unit vectors.
 * Merges while the best pair's mean similarity is at least `minSim`, and never stops above `maxClusters`.
 */
export function clusterAverage(vecs: Float32Array[], minSim: number, maxClusters: number): number[] {
  const n = vecs.length;
  const sim = vecs.map((a) => vecs.map((b) => cosine(a, b)));
  let clusters = vecs.map((_, i) => [i]);
  const linkage = (A: number[], B: number[]) => {
    let s = 0;
    for (const i of A) for (const j of B) s += sim[i][j];
    return s / (A.length * B.length);
  };
  while (clusters.length > 1) {
    let best = -Infinity, bi = 0, bj = 1;
    for (let i = 0; i < clusters.length; i++)
      for (let j = i + 1; j < clusters.length; j++) {
        const s = linkage(clusters[i], clusters[j]);
        if (s > best) [best, bi, bj] = [s, i, j];
      }
    if (best < minSim && clusters.length <= maxClusters) break;
    clusters[bi] = clusters[bi].concat(clusters[bj]);
    clusters = clusters.filter((_, k) => k !== bj);
  }
  const labels = new Array<number>(n).fill(0);
  // Number clusters by first appearance.
  clusters.sort((a, b) => Math.min(...a) - Math.min(...b)).forEach((c, k) => c.forEach((i) => (labels[i] = k)));
  return labels;
}

export interface Segment {
  start: number; // seconds
  end: number;
}

/** Finds speech in a voice-only track: adaptive energy gate, small gaps merged, long runs split at their quietest point. */
export function findSpeech(x: Float32Array, sr: number): Segment[] {
  const hop = Math.round(sr * 0.02);
  const n = Math.floor(x.length / hop);
  const db = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) s += x[i] * x[i];
    db[f] = 10 * Math.log10(s / hop + 1e-12);
  }
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.2)] ?? -100;
  const peak = sorted[Math.floor(n * 0.98)] ?? 0;
  const gate = Math.max(floor + 12, peak - 35, -55);
  // Smooth over 100 ms so consonant dips don't cut words.
  const on: boolean[] = [];
  for (let f = 0; f < n; f++) {
    let m = -Infinity;
    for (let k = Math.max(0, f - 2); k <= Math.min(n - 1, f + 2); k++) m = Math.max(m, db[k]);
    on.push(m > gate);
  }
  let segs: Segment[] = [];
  for (let f = 0; f < n; f++) {
    if (!on[f]) continue;
    let g = f;
    while (g < n && on[g]) g++;
    segs.push({ start: f * 0.02, end: g * 0.02 });
    f = g;
  }
  // Merge gaps under 0.3 s (breaths, short pauses inside a sentence).
  const merged: Segment[] = [];
  for (const s of segs) {
    const last = merged.at(-1);
    if (last && s.start - last.end < 0.3) last.end = s.end;
    else merged.push({ ...s });
  }
  segs = merged.filter((s) => s.end - s.start >= 0.25);
  // Split anything over 8 s at its quietest 200 ms near the middle third.
  const out: Segment[] = [];
  const split = (s: Segment) => {
    if (s.end - s.start <= 8) return out.push(s);
    const a = Math.floor((s.start + (s.end - s.start) / 3) / 0.02), b = Math.floor((s.end - (s.end - s.start) / 3) / 0.02);
    let best = a, low = Infinity;
    for (let f = a; f < b; f++) {
      const v = (db[f - 1] ?? 0) + db[f] + (db[f + 1] ?? 0);
      if (v < low) [low, best] = [v, f];
    }
    split({ start: s.start, end: best * 0.02 });
    split({ start: best * 0.02, end: s.end });
  };
  segs.forEach(split);
  return out.map((s) => ({ start: Math.max(0, s.start - 0.06), end: Math.min(x.length / sr, s.end + 0.08) }));
}

/** Linear-phase low-pass + linear interpolation; good enough for speech models. */
export function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const taps = 31, fc = (0.45 * to) / from;
  const k = new Float32Array(taps);
  let ks = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - (taps - 1) / 2;
    const sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
    k[i] = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1)));
    ks += k[i];
  }
  const out = new Float32Array(Math.floor((x.length * to) / from));
  const half = (taps - 1) / 2;
  const at = (i: number) => {
    let s = 0;
    for (let j = 0; j < taps; j++) s += (x[i + j - half] ?? 0) * k[j];
    return s / ks;
  };
  for (let i = 0; i < out.length; i++) {
    const p = (i * from) / to, i0 = Math.floor(p), f = p - i0;
    out[i] = at(i0) * (1 - f) + at(i0 + 1) * f;
  }
  return out;
}
