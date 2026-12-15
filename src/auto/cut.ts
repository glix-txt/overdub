// Cuts the first part of a long or oversized video, in the browser, without re-encoding
// (ffmpeg.wasm stream copy). Also rewraps containers the stage can't play, such as MKV or AVI,
// into MP4 or WebM. The ffmpeg core (~31 MB) loads from a CDN only when a video needs it.

import { FFmpeg, FFFSType } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';

const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';

export async function cutVideo(file: File, seconds: number, onProgress: (fraction: number) => void): Promise<File> {
  const ff = new FFmpeg();
  ff.on('log', ({ message }) => {
    const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
    if (m) onProgress(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / seconds));
  });
  try {
    await ff.load({
      coreURL: await toBlobURL(`${CORE}/ffmpeg-core.js`, 'text/javascript'),
      wasmURL: await toBlobURL(`${CORE}/ffmpeg-core.wasm`, 'application/wasm'),
    });
    // WORKERFS reads the file in place, so even multi-GB videos never sit in memory whole.
    await ff.createDir('/in');
    await ff.mount(FFFSType.WORKERFS, { files: [file] }, '/in');
    const input = `/in/${file.name}`;
    const base = file.name.replace(/\.[^.]+$/, '');
    // MP4 first (H.264, HEVC, AV1); WebM for VP8/VP9.
    for (const [ext, type, extra] of [
      ['mp4', 'video/mp4', ['-movflags', '+faststart']],
      ['webm', 'video/webm', []],
    ] as const) {
      const out = `/out.${ext}`;
      const code = await ff.exec(['-i', input, '-t', String(seconds), '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-avoid_negative_ts', 'make_zero', ...extra, out]);
      if (code === 0) {
        const data = (await ff.readFile(out)) as Uint8Array;
        return new File([data as Uint8Array<ArrayBuffer>], `${base}.${ext}`, { type });
      }
      await ff.deleteFile(out).catch(() => {});
    }
    throw new Error("This video couldn't be cut. Try a different file, such as an MP4.");
  } finally {
    ff.terminate();
  }
}

/**
 * Cuts `seconds` from `start` exactly (re-encodes to H.264/AAC at ≤720p), for a precise scene.
 * Slower than cutVideo: about real time for 720p in a single-threaded browser.
 */
export async function encodeSegment(file: File, start: number, seconds: number, onProgress: (fraction: number) => void): Promise<File> {
  const ff = new FFmpeg();
  ff.on('log', ({ message }) => {
    const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
    if (m) onProgress(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / seconds));
  });
  try {
    await ff.load({
      coreURL: await toBlobURL(`${CORE}/ffmpeg-core.js`, 'text/javascript'),
      wasmURL: await toBlobURL(`${CORE}/ffmpeg-core.wasm`, 'application/wasm'),
    });
    await ff.createDir('/in');
    await ff.mount(FFFSType.WORKERFS, { files: [file] }, '/in');
    const code = await ff.exec([
      '-ss', String(start), '-i', `/in/${file.name}`, '-t', String(seconds),
      '-map', '0:v:0', '-map', '0:a:0',
      '-vf', 'scale=trunc(min(1280\\,iw)/2)*2:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '/out.mp4',
    ]);
    if (code !== 0) throw new Error('Encoding failed.');
    const data = (await ff.readFile('/out.mp4')) as Uint8Array;
    return new File([data as Uint8Array<ArrayBuffer>], file.name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4' });
  } finally {
    ff.terminate();
  }
}
