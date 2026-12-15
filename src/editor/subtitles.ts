// SRT, WebVTT and ASS/SSA → timed cues, with the speaker when the file says who talks.

export interface Cue {
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
}

export function parseSubtitles(text: string, filename = ''): Cue[] {
  const t = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  let cues: Cue[];
  if (/^\s*\[Script Info\]|\n\[Events\]/i.test(t) || /\.(ass|ssa)$/i.test(filename)) cues = parseAss(t);
  else if (/^\s*WEBVTT/.test(t) || /\.vtt$/i.test(filename)) cues = parseBlocks(t, true);
  else cues = parseBlocks(t, false);
  return cues.filter((c) => c.endMs > c.startMs && c.text).sort((a, b) => a.startMs - b.startMs);
}

/** "01:02:03,456", "02:03.456", "0:00:01.50" (ASS centiseconds) → ms. */
export function parseTime(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const [, h = '0', min, sec, frac = '0'] = m;
  return ((Number(h) * 60 + Number(min)) * 60 + Number(sec)) * 1000 + Number(frac.padEnd(3, '0'));
}

const SPEAKER_PREFIX = /^(?:\[([^\]]{1,30})\]|([A-Za-z][\w .'-]{0,29}):)\s+(.+)$/;

function cleanText(raw: string): { text: string; speaker?: string } {
  let speaker: string | undefined;
  const voice = raw.match(/<v(?:\.[\w.]+)?\s+([^>]+)>/i); // WebVTT voice tag
  if (voice) speaker = voice[1].trim();
  let text = raw
    .replace(/<[^>]*>/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[Nn]|\\h/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  const prefix = text.match(SPEAKER_PREFIX);
  if (!speaker && prefix && (prefix[1] ?? prefix[2]).trim().split(/\s+/).length <= 3) {
    speaker = (prefix[1] ?? prefix[2]).trim();
    text = prefix[3].trim();
  }
  return { text, speaker };
}

function parseBlocks(t: string, vtt: boolean): Cue[] {
  const cues: Cue[] = [];
  for (const block of t.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const startMs = parseTime(a);
    const endMs = parseTime(b.trim().split(/\s+/)[0]); // VTT cue settings follow the end time
    if (startMs === null || endMs === null) continue;
    const body = lines.slice(i + 1).join(' ');
    if (vtt && /^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    cues.push({ startMs, endMs, ...cleanText(body) });
  }
  return cues;
}

function parseAss(t: string): Cue[] {
  const cues: Cue[] = [];
  let inEvents = false;
  let fields: string[] = [];
  for (const line of t.split('\n')) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inEvents = /^\[Events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;
    if (/^Format:/i.test(trimmed)) {
      fields = trimmed.slice(7).split(',').map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(trimmed) || fields.length === 0) continue;
    const parts = trimmed.slice(9).split(',');
    const values = [...parts.slice(0, fields.length - 1), parts.slice(fields.length - 1).join(',')].map((v) => v.trim());
    const get = (name: string) => values[fields.indexOf(name)] ?? '';
    const startMs = parseTime(get('start'));
    const endMs = parseTime(get('end'));
    if (startMs === null || endMs === null) continue;
    const { text, speaker } = cleanText(get('text'));
    cues.push({ startMs, endMs, text, speaker: get('name') || speaker });
  }
  return cues;
}
