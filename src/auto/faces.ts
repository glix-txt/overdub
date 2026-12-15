// Face identity for portraits: SFace (OpenCV Zoo, Apache-2.0, int8, ~10 MB) on faces aligned from
// MediaPipe's eye/nose/mouth keypoints, so two shots of one person match and two people don't.

import * as ort from 'onnxruntime-web/webgpu';
import { normalize } from './cluster';

const SFACE = 'https://huggingface.co/opencv/face_recognition_sface/resolve/main/face_recognition_sface_2021dec_int8.onnx';
const MODEL_CACHE = 'overdub-models-v1';

// ArcFace 112×112 template: left eye, right eye (as seen in the image), nose tip, mouth centre.
const TEMPLATE: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [56.1396, 92.2848],
];

export interface Keypoint {
  x: number; // 0..1
  y: number;
}

/** Same cosine threshold OpenCV recommends for SFace (≥ 0.363 = same person). */
export const SAME_FACE = 0.363;

export async function loadFaceEmbedder(): Promise<(frame: HTMLCanvasElement, kp: Keypoint[]) => Promise<Float32Array | null>> {
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;
  const cache = await caches.open(MODEL_CACHE);
  let res = await cache.match(SFACE);
  if (!res) {
    const net = await fetch(SFACE);
    if (!net.ok) throw new Error(`face model download failed (${net.status})`);
    await cache.put(SFACE, net.clone());
    res = net;
  }
  const session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] });
  const aligned = Object.assign(document.createElement('canvas'), { width: 112, height: 112 });
  const ag = aligned.getContext('2d', { willReadFrequently: true })!;

  return async (frame, kp) => {
    // MediaPipe keypoints: [eye, eye, nose tip, mouth centre, ear, ear].
    if (kp.length < 4) return null;
    const px = kp.slice(0, 4).map((p) => [p.x * frame.width, p.y * frame.height] as [number, number]);
    if (px[0][0] > px[1][0]) [px[0], px[1]] = [px[1], px[0]];
    const m = similarityTransform(px, TEMPLATE);
    ag.setTransform(1, 0, 0, 1, 0, 0);
    ag.clearRect(0, 0, 112, 112);
    ag.setTransform(m.a, m.b, -m.b, m.a, m.tx, m.ty);
    ag.drawImage(frame, 0, 0);
    const { data } = ag.getImageData(0, 0, 112, 112);
    // NCHW, RGB, 0..255 (OpenCV's blobFromImage with swapRB on a BGR frame).
    const input = new Float32Array(3 * 112 * 112);
    for (let i = 0; i < 112 * 112; i++) {
      input[i] = data[i * 4];
      input[112 * 112 + i] = data[i * 4 + 1];
      input[2 * 112 * 112 + i] = data[i * 4 + 2];
    }
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 112, 112]) });
    return normalize(Float32Array.from(out[session.outputNames[0]].data as Float32Array));
  };
}

/** Least-squares similarity transform (rotation, uniform scale, shift) taking `src` points onto `dst`. */
function similarityTransform(src: [number, number][], dst: [number, number][]) {
  const n = src.length;
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) (sx += src[i][0] / n), (sy += src[i][1] / n), (dx += dst[i][0] / n), (dy += dst[i][1] / n);
  let num_a = 0, num_b = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i][0] - sx, y = src[i][1] - sy, u = dst[i][0] - dx, v = dst[i][1] - dy;
    num_a += x * u + y * v;
    num_b += x * v - y * u;
    den += x * x + y * y;
  }
  const a = num_a / den, b = num_b / den;
  // u = a·x − b·y + tx ; v = b·x + a·y + ty
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}
