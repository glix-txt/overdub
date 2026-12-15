// Line timeline: ruler, waveform, one lane per character. Drag a block to move it,
// drag its edges to retime, double-click a lane to add a line, wheel to scroll, Ctrl+wheel to zoom.

import type { Character, Line } from '../clip';

export interface TimelineModel {
  durationMs: number;
  characters: Character[];
  lines: Line[];
  /** Max |sample| per 10 ms of the waveform source, clip-relative; empty when there is no audio. */
  peaks: Float32Array;
  selectedId: string | null;
  playheadMs: number;
  /** Trim preview: shade everything outside [in, out]. */
  trim: { inMs: number; outMs: number } | null;
}

export interface TimelineEvents {
  select(id: string | null): void;
  seek(ms: number): void;
  /** Line times changed during a drag (live). */
  edited(): void;
  /** A drag finished with a change: record an undo step. */
  committed(): void;
  addLine(characterId: string, ms: number): void;
}

const RULER = 20;
const WAVE = 56;
const LANE = 30;
const EDGE = 6;
const MIN_LINE_MS = 150;

type Drag =
  | { kind: 'seek' }
  | { kind: 'move' | 'start' | 'end'; line: Line; x0: number; start0: number; end0: number; changed: boolean };

export class Timeline {
  viewStart = 0;
  viewMs = 30_000;
  private g: CanvasRenderingContext2D;
  private drag: Drag | null = null;
  private w = 0;
  private h = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private model: () => TimelineModel,
    private on: TimelineEvents,
  ) {
    this.g = canvas.getContext('2d')!;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('dblclick', (e) => this.dbl(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
  }

  fit(): void {
    this.viewStart = 0;
    this.viewMs = Math.max(2000, this.model().durationMs);
    this.draw();
  }

  /** Keep the playhead in view while playing. */
  follow(ms: number): void {
    if (ms < this.viewStart || ms > this.viewStart + this.viewMs) {
      this.viewStart = Math.max(0, ms - this.viewMs * 0.1);
      this.clampView();
    }
  }

  private clampView(): void {
    const dur = this.model().durationMs;
    this.viewMs = Math.min(Math.max(1000, this.viewMs), Math.max(1000, dur));
    this.viewStart = Math.min(Math.max(0, this.viewStart), Math.max(0, dur - this.viewMs));
  }

  private x(ms: number): number {
    return ((ms - this.viewStart) / this.viewMs) * this.w;
  }
  private ms(x: number): number {
    return this.viewStart + (x / this.w) * this.viewMs;
  }
  private laneTop(i: number): number {
    return RULER + WAVE + i * LANE;
  }

  private hit(px: number, py: number): { line: Line; part: 'move' | 'start' | 'end' } | null {
    const m = this.model();
    for (const line of m.lines) {
      const lane = m.characters.findIndex((c) => c.id === line.characterId);
      const top = this.laneTop(Math.max(0, lane));
      if (py < top + 3 || py > top + LANE - 3) continue;
      const x0 = this.x(line.startMs);
      const x1 = this.x(line.endMs);
      if (px < x0 - 2 || px > x1 + 2) continue;
      if (px - x0 <= EDGE) return { line, part: 'start' };
      if (x1 - px <= EDGE) return { line, part: 'end' };
      return { line, part: 'move' };
    }
    return null;
  }

  private pos(e: MouseEvent): [number, number] {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private down(e: PointerEvent): void {
    const [px, py] = this.pos(e);
    this.canvas.setPointerCapture(e.pointerId);
    const h = py > RULER + WAVE ? this.hit(px, py) : null;
    if (h) {
      this.on.select(h.line.id);
      this.drag = { kind: h.part, line: h.line, x0: px, start0: h.line.startMs, end0: h.line.endMs, changed: false };
    } else {
      if (py > RULER + WAVE) this.on.select(null);
      this.drag = { kind: 'seek' };
      this.on.seek(this.clampMs(this.ms(px)));
    }
  }

  private clampMs(ms: number): number {
    return Math.min(this.model().durationMs, Math.max(0, ms));
  }

  private move(e: PointerEvent): void {
    const [px, py] = this.pos(e);
    const d = this.drag;
    if (!d) {
      const h = py > RULER + WAVE ? this.hit(px, py) : null;
      this.canvas.style.cursor = !h ? 'default' : h.part === 'move' ? 'grab' : 'ew-resize';
      return;
    }
    if (d.kind === 'seek') return this.on.seek(this.clampMs(this.ms(px)));
    const dms = Math.round(((px - d.x0) / this.w) * this.viewMs);
    const dur = this.model().durationMs;
    const l = d.line;
    if (d.kind === 'move') {
      const len = d.end0 - d.start0;
      l.startMs = Math.min(Math.max(0, d.start0 + dms), dur - len);
      l.endMs = l.startMs + len;
    } else if (d.kind === 'start') l.startMs = Math.min(Math.max(0, d.start0 + dms), l.endMs - MIN_LINE_MS);
    else l.endMs = Math.max(Math.min(dur, d.end0 + dms), l.startMs + MIN_LINE_MS);
    d.changed = d.changed || l.startMs !== d.start0 || l.endMs !== d.end0;
    this.on.edited();
  }

  private up(e: PointerEvent): void {
    const d = this.drag;
    this.drag = null;
    this.canvas.releasePointerCapture(e.pointerId);
    if (d && d.kind !== 'seek' && d.changed) this.on.committed();
  }

  private dbl(e: MouseEvent): void {
    const [px, py] = this.pos(e);
    if (py < RULER + WAVE || this.hit(px, py)) return;
    const lane = Math.floor((py - RULER - WAVE) / LANE);
    const ch = this.model().characters[lane];
    if (ch) this.on.addLine(ch.id, this.clampMs(this.ms(px)));
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const [px] = this.pos(e);
    if (e.ctrlKey || e.metaKey) {
      const at = this.ms(px);
      this.viewMs *= Math.exp(e.deltaY * 0.002);
      this.clampView();
      this.viewStart = at - (px / this.w) * this.viewMs;
    } else {
      this.viewStart += ((e.deltaX || e.deltaY) / this.w) * this.viewMs;
    }
    this.clampView();
    this.draw();
  }

  draw(): void {
    const m = this.model();
    const dpr = window.devicePixelRatio || 1;
    const lanes = Math.max(1, m.characters.length);
    this.w = this.canvas.clientWidth;
    this.h = RULER + WAVE + lanes * LANE + 6;
    this.canvas.style.height = `${this.h}px`;
    if (this.canvas.width !== Math.round(this.w * dpr) || this.canvas.height !== Math.round(this.h * dpr)) {
      this.canvas.width = Math.round(this.w * dpr);
      this.canvas.height = Math.round(this.h * dpr);
    }
    const g = this.g;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#161824';
    g.fillRect(0, 0, this.w, this.h);
    if (this.w === 0) return;

    // Ruler
    const steps = [500, 1000, 2000, 5000, 10000, 30000, 60000];
    const step = steps.find((s) => (s / this.viewMs) * this.w >= 70) ?? 60000;
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = '#8d90a6';
    g.strokeStyle = '#2e3145';
    for (let t = Math.floor(this.viewStart / step) * step; t <= this.viewStart + this.viewMs; t += step) {
      const x = Math.round(this.x(t)) + 0.5;
      g.beginPath();
      g.moveTo(x, RULER - 6);
      g.lineTo(x, this.h);
      g.stroke();
      const s = t / 1000;
      g.fillText(step < 1000 ? s.toFixed(1) : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`, x + 3, 13);
    }

    // Waveform (10 ms buckets)
    const mid = RULER + WAVE / 2;
    g.fillStyle = '#3c4a7a';
    if (m.peaks.length) {
      for (let px = 0; px < this.w; px++) {
        const a = Math.max(0, Math.floor(this.ms(px) / 10));
        const b = Math.min(m.peaks.length, Math.max(a + 1, Math.floor(this.ms(px + 1) / 10)));
        let peak = 0;
        for (let i = a; i < b; i++) peak = Math.max(peak, m.peaks[i]);
        const hgt = Math.max(1, peak * (WAVE / 2 - 4));
        g.fillRect(px, mid - hgt, 1, hgt * 2);
      }
    } else {
      g.fillStyle = '#8d90a6';
      g.fillText('No audio waveform', 8, mid + 4);
    }

    // Lanes and line blocks
    m.characters.forEach((_c, i) => {
      g.fillStyle = i % 2 ? '#1b1e2c' : '#1e2132';
      g.fillRect(0, this.laneTop(i), this.w, LANE);
    });
    for (const line of m.lines) {
      const lane = m.characters.findIndex((c) => c.id === line.characterId);
      if (lane < 0) continue;
      const x0 = this.x(line.startMs);
      const x1 = this.x(line.endMs);
      if (x1 < 0 || x0 > this.w) continue;
      const top = this.laneTop(lane) + 3;
      g.fillStyle = m.characters[lane].color ?? '#888';
      g.globalAlpha = 0.85;
      g.beginPath();
      g.roundRect(x0, top, Math.max(2, x1 - x0), LANE - 6, 5);
      g.fill();
      g.globalAlpha = 1;
      if (line.id === m.selectedId) {
        g.strokeStyle = '#f2c14e';
        g.lineWidth = 2;
        g.stroke();
        g.lineWidth = 1;
      }
      g.save();
      g.beginPath();
      g.rect(x0 + 4, top, Math.max(0, x1 - x0 - 8), LANE - 6);
      g.clip();
      g.fillStyle = '#fff';
      g.fillText(Object.values(line.text)[0] ?? '', x0 + 6, top + 16);
      g.restore();
    }
    // Lane labels on top so they stay readable.
    g.font = '600 11px system-ui, sans-serif';
    m.characters.forEach((c, i) => {
      const label = c.name;
      const wdt = g.measureText(label).width + 10;
      g.fillStyle = '#000a';
      g.fillRect(0, this.laneTop(i), wdt, 14);
      g.fillStyle = c.color ?? '#ccc';
      g.fillText(label, 5, this.laneTop(i) + 11);
    });

    if (m.trim) {
      g.fillStyle = '#000000aa';
      const a = this.x(m.trim.inMs);
      const b = this.x(m.trim.outMs);
      if (a > 0) g.fillRect(0, RULER, a, this.h);
      if (b < this.w) g.fillRect(b, RULER, this.w - b, this.h);
    }

    const ph = Math.round(this.x(m.playheadMs)) + 0.5;
    g.strokeStyle = '#e5484d';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(ph, 0);
    g.lineTo(ph, this.h);
    g.stroke();
    g.lineWidth = 1;
  }
}

/** Max |sample| per 10 ms bucket, for the timeline waveform. */
export function computePeaks(buf: AudioBuffer): Float32Array {
  const hop = Math.round(buf.sampleRate / 100);
  const n = Math.ceil(buf.length / hop);
  const out = new Float32Array(n);
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  for (let i = 0; i < n; i++) {
    let p = 0;
    for (const d of chans) for (let j = i * hop; j < Math.min(d.length, (i + 1) * hop); j += 4) p = Math.max(p, Math.abs(d[j]));
    out[i] = p;
  }
  let max = 0;
  for (const v of out) max = Math.max(max, v);
  if (max > 0) for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] / max);
  return out;
}
