// The recording booth: one player's lines, their takes, and the per-line record sequence.

import { $, app, endMix, fmtDelta, playRange, setStatus, startMix, stopPlayback } from './app';
import { extract, waitUntil } from './audio';
import { characterOf, lineText, type Line } from './clip';
import type { TakeRef } from './playback';
import { scoreTake } from './scoring';
import { takeToRef, type Take } from './takes';

const TAIL_SEC = 0.3;

export const boothSettings = { runIn: 0.4, hearOthers: true, guide: false };

export interface BoothOptions {
  lines: Line[];
  mode: 'solo' | 'multi';
  /** Other parts to hear while recording. Multiplayer passes none: performances stay secret. */
  otherRefs: (exceptLineId: string) => TakeRef[];
  onSubmit?: () => void;
}

export class Booth {
  takes = new Map<string, Take[]>();
  busy = false;
  private idx = 0;
  private seq = 0;
  private locked = false;
  private opts: BoothOptions = { lines: [], mode: 'solo', otherRefs: () => [] };
  private spans: HTMLSpanElement[] = [];
  private lit = 0;

  constructor() {
    $('record').onclick = () => void this.record();
    $('stop').onclick = stopPlayback;
    $('prev').onclick = () => this.go(-1);
    $('next').onclick = () => this.go(1);
    $('compare').onclick = () => void this.compare();
    $('submitTakes').onclick = () => {
      if (this.allRecorded() && !this.locked) this.opts.onSubmit?.();
    };
  }

  configure(opts: BoothOptions): void {
    this.opts = opts;
    this.takes = new Map();
    this.idx = 0;
    this.locked = false;
    this.render();
  }

  get lines(): Line[] {
    return this.opts.lines;
  }

  get line(): Line | undefined {
    return this.lines[this.idx];
  }

  lock(): void {
    this.locked = true;
    this.render();
  }

  chosen(lineId: string): Take | undefined {
    const list = this.takes.get(lineId) ?? [];
    return list.find((t) => t.starred) ?? list[list.length - 1];
  }

  chosenRefs(exceptLineId?: string): TakeRef[] {
    return this.lines.flatMap((l) => {
      const t = l.id === exceptLineId ? undefined : this.chosen(l.id);
      return t ? [takeToRef(app.bundle.manifest, t)] : [];
    });
  }

  allRecorded(): boolean {
    return this.lines.length > 0 && this.lines.every((l) => (this.takes.get(l.id)?.length ?? 0) > 0);
  }

  private list(lineId: string): Take[] {
    let l = this.takes.get(lineId);
    if (!l) this.takes.set(lineId, (l = []));
    return l;
  }

  async record(): Promise<void> {
    const line = this.line;
    if (this.busy || this.locked || !line) return;
    this.busy = true;
    this.render();
    setStatus('Recording…');
    const { engine, bundle } = app;
    const ctx = engine.ctx;
    const sr = ctx.sampleRate;
    const from = Math.max(0, line.startMs / 1000 - boothSettings.runIn);
    const to = Math.min(bundle.manifest.durationMs / 1000, line.endMs / 1000 + TAIL_SEC);
    const lat = engine.latencyMs / 1000;

    try {
      await engine.acquireMic();
    } catch (err) {
      this.busy = false;
      setStatus(`Could not open the microphone: ${(err as Error).message}`);
      this.render();
      return;
    }
    engine.startCapture();
    const { T0, token } = startMix(this.opts.otherRefs(line.id), from, to, 'record', { guide: boothSettings.guide });
    // Keep capturing until the latest sound the user could make in time has travelled back through the mic.
    await waitUntil(ctx, T0 + (to - from) + Math.max(0, lat) + 0.08, token);
    const cap = await engine.stopCapture();
    engine.releaseMic();
    endMix(token);
    this.busy = false;
    if (token.cancelled) {
      setStatus('Take discarded.');
      this.render();
      return;
    }

    // Shift by the measured latency: what was captured at context time T0 + lat lines up with clip time `from`.
    const length = Math.round((to - from) * sr);
    const samples = extract(cap, Math.round((T0 + lat) * sr), length);
    const buffer = ctx.createBuffer(1, length, sr);
    buffer.copyToChannel(samples, 0);
    const score = scoreTake(samples, sr, from * 1000, line);
    const list = this.list(line.id);
    list.push({ id: ++this.seq, lineId: line.id, buffer, clipStartSec: from, score, starred: false });
    setStatus(
      score.speechStartMs === null
        ? 'No speech detected. Check the mic level and gain.'
        : `Take ${list.length}: ${score.score} pts (start ${fmtDelta(score.startDeltaMs)}, end ${fmtDelta(score.endDeltaMs)})`,
    );
    this.render();
  }

  playTake(take: Take): Promise<boolean> {
    return playRange([takeToRef(app.bundle.manifest, take)], take.clipStartSec, take.clipStartSec + take.buffer.duration, 'play');
  }

  async compare(): Promise<void> {
    const line = this.line;
    const list = line ? (this.takes.get(line.id) ?? []) : [];
    if (list.length < 2) return setStatus('Record at least two takes to compare.');
    const latest = list[list.length - 1];
    const other = list.find((t) => t.starred && t !== latest) ?? list[list.length - 2];
    const n = (t: Take) => list.indexOf(t) + 1;
    setStatus(`Comparing: take ${n(other)}…`);
    if (!(await this.playTake(other))) return;
    setStatus(`Comparing: take ${n(latest)}…`);
    if (await this.playTake(latest)) setStatus(`Compared take ${n(other)} with take ${n(latest)}.`);
  }

  toggleStar(take: Take): void {
    const list = this.list(take.lineId);
    const was = take.starred;
    list.forEach((t) => (t.starred = false));
    take.starred = !was;
    this.render();
  }

  deleteTake(take: Take): void {
    const list = this.list(take.lineId);
    list.splice(list.indexOf(take), 1);
    this.render();
  }

  go(delta: number): void {
    if (this.busy) return;
    stopPlayback();
    this.idx = Math.max(0, Math.min(this.lines.length - 1, this.idx + delta));
    setStatus('');
    this.render();
  }

  handleKey(k: string): boolean {
    const latest = this.line ? (this.takes.get(this.line.id) ?? []).at(-1) : undefined;
    if (k === 'r') void this.record();
    else if (k === 'arrowleft') this.go(-1);
    else if (k === 'arrowright') this.go(1);
    else if (k === 'c') void this.compare();
    else if (k === 'p' && latest) void this.playTake(latest);
    else if (k === 's' && latest) this.toggleStar(latest);
    else return false;
    return true;
  }

  render(): void {
    const line = this.line;
    const clip = app.bundle?.manifest;
    const multi = this.opts.mode === 'multi';
    $('submitTakes').hidden = !multi;
    $<HTMLButtonElement>('submitTakes').disabled = this.busy || this.locked || !this.allRecorded();
    $('soloClipRow').hidden = multi;
    $('hearOthersRow').hidden = multi;
    $('guideRow').hidden = !app.bundle?.guide;
    if (!line || !clip) return;

    const ch = characterOf(clip, line);
    app.bundle.media.drawPortrait($<HTMLCanvasElement>('portrait'), ch);
    $('charName').textContent = ch.name;
    $('lineCount').textContent = `Line ${this.idx + 1} of ${this.lines.length}${multi ? ' (yours)' : ''}`;

    const box = $('lineText');
    box.replaceChildren();
    this.spans = [...lineText(clip, line)].map((c) => {
      const s = document.createElement('span');
      s.textContent = c;
      box.append(s);
      return s;
    });
    this.lit = 0;

    const next = clip.lines[clip.lines.indexOf(line) + 1];
    $('nextLine').textContent = next ? `${characterOf(clip, next).name}: ${lineText(clip, next)}` : '(end of clip)';

    $<HTMLButtonElement>('prev').disabled = this.busy || this.idx === 0;
    $<HTMLButtonElement>('next').disabled = this.busy || this.idx === this.lines.length - 1;
    $<HTMLButtonElement>('record').disabled = this.busy || this.locked;
    $<HTMLButtonElement>('calibrate').disabled = this.busy;

    const list = this.list(line.id);
    const ol = $('takes');
    ol.replaceChildren();
    if (list.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No takes yet. Press R to record.';
      ol.append(li);
    }
    list.forEach((t, i) => {
      const li = document.createElement('li');
      li.classList.toggle('starred', t.starred);
      const info = document.createElement('span');
      info.className = 'info';
      info.textContent =
        t.score.speechStartMs === null
          ? `#${i + 1} · silence`
          : `#${i + 1} · ${t.score.score} pts · start ${fmtDelta(t.score.startDeltaMs)} · end ${fmtDelta(t.score.endDeltaMs)}`;
      const btn = (label: string, title: string, fn: () => void) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.title = title;
        b.disabled = this.busy || (this.locked && label !== '▶');
        b.onclick = fn;
        return b;
      };
      li.append(
        btn('▶', 'Play with the picture', () => void this.playTake(t)),
        info,
        btn(t.starred ? '★' : '☆', 'Star: use this take in the premiere', () => this.toggleStar(t)),
        btn('✕', 'Delete take', () => this.deleteTake(t)),
      );
      ol.append(li);
    });
  }

  /** Karaoke fill at the original actor's pace, driven by the audio clock. */
  frame(t: number | null): void {
    const line = this.line;
    if (!line) return;
    const p = t === null ? 0 : Math.min(1, Math.max(0, (t - line.startMs) / (line.endMs - line.startMs)));
    const lit = Math.round(p * this.spans.length);
    if (lit !== this.lit) {
      this.spans.forEach((s, i) => s.classList.toggle('on', i < lit));
      this.lit = lit;
    }
  }
}
