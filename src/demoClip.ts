// The hardcoded phase 1 clip. Picture and music are generated in code, so there are no rights issues
// and nothing to download. Mouth movement follows the original line timings, as real footage would.

import { activeLine, type Character, type ClipManifest } from './clip';

export const demoClip: ClipManifest = {
  formatVersion: 1,
  id: '7f3c2a3e-0b8e-4b7e-9d0a-demo00000001',
  title: 'The Last Biscuit',
  language: 'en',
  ageRating: 'everyone',
  durationMs: 21000,
  characters: [
    { id: 'c1', name: 'Captain Vex', look: 'human', color: '#2a9d8f' },
    { id: 'c2', name: 'BOLT-9', look: 'robot', color: '#e07a3f' },
  ],
  lines: [
    { id: 'l1', characterId: 'c1', startMs: 1500, endMs: 3600, text: { en: 'Bolt, report. Why is the ship making that noise?' } },
    { id: 'l2', characterId: 'c2', startMs: 4200, endMs: 6600, text: { en: 'That noise, Captain, is the sound of my disappointment.' }, effects: [{ type: 'robot', hz: 55 }] },
    { id: 'l3', characterId: 'c1', startMs: 7400, endMs: 9300, text: { en: "Robots don't get disappointed." } },
    { id: 'l4', characterId: 'c2', startMs: 9900, endMs: 12600, text: { en: 'Then explain why I just ate the last biscuit.' }, effects: [{ type: 'robot', hz: 55 }] },
    { id: 'l5', characterId: 'c1', startMs: 13400, endMs: 15200, text: { en: "You don't even have a mouth!" } },
    { id: 'l6', characterId: 'c2', startMs: 15800, endMs: 18800, text: { en: 'Correct. Which makes this even more impressive.' }, effects: [{ type: 'robot', hz: 55 }, { type: 'echo', delayMs: 140, feedback: 0.25 }] },
  ],
};

const BISCUIT_GONE_MS = 11300;

export async function renderBacking(sampleRate: number, durationMs: number): Promise<AudioBuffer> {
  const total = durationMs / 1000;
  const oc = new OfflineAudioContext(2, Math.ceil(total * sampleRate), sampleRate);
  const master = oc.createGain();
  master.gain.setValueAtTime(0.35, 0);
  master.gain.setValueAtTime(0.35, total - 1.5);
  master.gain.linearRampToValueAtTime(0, total);
  master.connect(oc.destination);

  const beat = 60 / 96;
  const chords = [[57, 60, 64], [53, 57, 60], [55, 59, 62], [52, 55, 59]]; // Am F G Em
  const mtof = (m: number) => 440 * 2 ** ((m - 69) / 12);
  const noise = oc.createBuffer(1, Math.round(sampleRate * 0.1), sampleRate);
  noise.getChannelData(0).forEach((_, i, d) => (d[i] = Math.random() * 2 - 1));

  for (let bar = 0; bar * 4 * beat < total; bar++) {
    const t = bar * 4 * beat;
    const chord = chords[bar % chords.length];
    const barEnd = Math.min(total, t + 4 * beat);
    for (const n of chord) {
      const o = oc.createOscillator();
      o.type = 'triangle';
      o.frequency.value = mtof(n);
      const g = oc.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.05, t + 0.3);
      g.gain.setValueAtTime(0.05, barEnd - 0.3);
      g.gain.linearRampToValueAtTime(0, barEnd);
      o.connect(g).connect(master);
      o.start(t);
      o.stop(barEnd);
    }
    for (let b = 0; b < 8; b++) {
      const bt = t + (b * beat) / 2;
      if (bt >= total) break;
      if (b % 2 === 0) {
        const o = oc.createOscillator();
        o.frequency.value = mtof(chord[0] - 24);
        const g = oc.createGain();
        g.gain.setValueAtTime(0.3, bt);
        g.gain.exponentialRampToValueAtTime(0.001, bt + beat * 0.9);
        o.connect(g).connect(master);
        o.start(bt);
        o.stop(bt + beat);
      }
      const hat = oc.createBufferSource();
      hat.buffer = noise;
      const hp = oc.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 7000;
      const g = oc.createGain();
      g.gain.setValueAtTime(b % 2 ? 0.05 : 0.09, bt);
      g.gain.exponentialRampToValueAtTime(0.001, bt + 0.05);
      hat.connect(hp).connect(g).connect(master);
      hat.start(bt);
      hat.stop(bt + 0.06);
    }
  }
  return oc.startRendering();
}

function mouthAt(clip: ClipManifest, charId: string, tMs: number): number {
  const line = activeLine(clip, tMs);
  if (!line || line.characterId !== charId) return 0;
  return 0.15 + 0.85 * Math.abs(Math.sin(tMs / 85) * Math.sin(tMs / 210 + 1));
}

export function drawCharacter(g: CanvasRenderingContext2D, ch: Character, x: number, y: number, s: number, mouth: number, tSec: number): void {
  g.save();
  g.translate(x, y);
  g.scale(s, s);
  const color = ch.color ?? '#888';
  if (ch.look === 'robot') {
    g.fillStyle = '#5b6170';
    g.beginPath();
    g.roundRect(-45, 30, 90, 110, 14);
    g.fill();
    g.fillStyle = '#3d424e';
    g.fillRect(-10, 14, 20, 20);
    g.strokeStyle = '#9aa3b5';
    g.lineWidth = 4;
    g.beginPath();
    g.moveTo(0, -70);
    g.lineTo(0, -92);
    g.stroke();
    g.fillStyle = Math.sin(tSec * 6) > 0 ? '#ff5a5a' : '#7a2a2a';
    g.beginPath();
    g.arc(0, -96, 7, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = color;
    g.beginPath();
    g.roundRect(-50, -70, 100, 88, 18);
    g.fill();
    g.fillStyle = '#1b1f2a';
    g.beginPath();
    g.roundRect(-38, -58, 76, 62, 10);
    g.fill();
    g.fillStyle = '#6ff3ff';
    g.fillRect(-26, -46, 16, 10);
    g.fillRect(10, -46, 16, 10);
    for (let i = 0; i < 7; i++) {
      const h = 3 + mouth * 18 * (0.5 + 0.5 * Math.sin(tSec * 30 + i * 1.7));
      g.fillRect(-24 + i * 7, -16 - h / 2, 4, h);
    }
  } else {
    g.fillStyle = color;
    g.beginPath();
    g.roundRect(-48, 30, 96, 110, 30);
    g.fill();
    g.fillStyle = '#e8c15a';
    g.beginPath();
    g.arc(-22, 60, 6, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#f0c39a';
    g.beginPath();
    g.arc(0, -20, 44, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#1d3d45';
    g.beginPath();
    g.ellipse(0, -52, 52, 13, 0, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.roundRect(-36, -86, 72, 36, 10);
    g.fill();
    g.fillStyle = '#e8c15a';
    g.fillRect(-36, -62, 72, 6);
    g.fillStyle = '#222';
    g.beginPath();
    g.arc(-15, -22, 5, 0, Math.PI * 2);
    g.arc(15, -22, 5, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#7a2b2b';
    g.beginPath();
    g.ellipse(0, 2, 12, 2 + mouth * 11, 0, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
}

export function drawPortrait(canvas: HTMLCanvasElement, ch: Character): void {
  const g = canvas.getContext('2d')!;
  const { width: w, height: h } = canvas;
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#20243a';
  g.beginPath();
  g.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
  g.fill();
  g.save();
  g.beginPath();
  g.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
  g.clip();
  drawCharacter(g, ch, w / 2, h * 0.8, w / 150, 0.2, 0);
  g.restore();
}

export function drawScene(g: CanvasRenderingContext2D, clip: ClipManifest, tMs: number): void {
  const { width: W, height: H } = g.canvas;
  const tSec = tMs / 1000;
  const sky = g.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#0b1026');
  sky.addColorStop(1, '#1b2350');
  g.fillStyle = sky;
  g.fillRect(0, 0, W, H);

  // Viewport window with drifting stars and a planet.
  g.save();
  g.beginPath();
  g.roundRect(40, 24, W - 80, H * 0.5, 30);
  g.clip();
  g.fillStyle = '#04060f';
  g.fillRect(0, 0, W, H);
  for (let i = 0; i < 90; i++) {
    const x = (((i * 97) % W) - tSec * (8 + (i % 3) * 6) + W * 4) % W;
    const y = 24 + ((i * 53) % (H * 0.5));
    g.globalAlpha = 0.4 + 0.6 * Math.abs(Math.sin(i + tSec * 1.3));
    g.fillStyle = '#fff';
    g.fillRect(x, y, 2, 2);
  }
  g.globalAlpha = 1;
  g.fillStyle = '#c0567a';
  g.beginPath();
  g.arc(520 - tSec * 6, 90, 46, 0, Math.PI * 2);
  g.fill();
  g.restore();
  g.strokeStyle = '#4b5594';
  g.lineWidth = 6;
  g.beginPath();
  g.roundRect(40, 24, W - 80, H * 0.5, 30);
  g.stroke();

  // Floor and console lights.
  g.fillStyle = '#2b3160';
  g.fillRect(0, H * 0.72, W, H * 0.28);
  for (let i = 0; i < 12; i++) {
    g.fillStyle = Math.sin(tSec * 3 + i * 2.1) > 0.3 ? '#7cf0a5' : '#285c40';
    g.fillRect(30 + i * 50, H * 0.76, 14, 6);
  }

  // Table and the biscuit at the centre of the drama.
  g.fillStyle = '#6b4a2f';
  g.fillRect(270, 296, 100, 12);
  if (tMs < BISCUIT_GONE_MS) {
    g.fillStyle = '#d9a45b';
    g.beginPath();
    g.arc(320, 288, 12, 0, Math.PI * 2);
    g.fill();
  } else {
    g.fillStyle = '#d9a45b';
    for (const [dx, dy] of [[-8, 0], [5, -2], [12, 1]]) g.fillRect(320 + dx, 292 + dy, 3, 3);
  }

  clip.characters.forEach((ch, i) => {
    const mouth = mouthAt(clip, ch.id, tMs);
    const x = W * (0.24 + 0.52 * i);
    drawCharacter(g, ch, x, 220 - mouth * 3, 0.9, mouth, tSec);
  });
}
