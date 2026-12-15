// Clip manifest format, version 1 (see design doc §6).

export type Effect =
  | { type: 'pitch'; semitones: number } // not applied yet: needs a time-preserving pitch shifter
  | { type: 'robot'; hz?: number }
  | { type: 'echo'; delayMs?: number; feedback?: number };

export interface Character {
  id: string;
  name: string;
  portrait?: string;
  /** Prototype only: the demo clip draws its characters in code instead of loading portrait files. */
  look?: 'human' | 'robot';
  color?: string;
}

export interface Line {
  id: string;
  characterId: string;
  startMs: number;
  endMs: number;
  text: Record<string, string>;
  effects?: Effect[];
}

export const CATEGORIES = ['Comedy', 'Drama', 'Action', 'Animation', 'Sci-fi', 'Horror', 'Kids', 'Other'] as const;

export interface ClipManifest {
  formatVersion: 1;
  id: string;
  title: string;
  language: string;
  ageRating: 'everyone' | 'teen' | 'mature';
  durationMs: number;
  /** Where clip time 0 sits inside the video/backing/guide files (ms). Set by Trim; defaults to 0. */
  sourceStartMs?: number;
  category?: string;
  /** Source and licence credit, shown wherever the clip is shown (e.g. CC BY attribution). */
  credit?: string;
  video?: string;
  backing?: string;
  guide?: string;
  characters: Character[];
  lines: Line[];
}

export function lineText(clip: ClipManifest, line: Line): string {
  return line.text[clip.language] ?? Object.values(line.text)[0] ?? '';
}

export function characterOf(clip: ClipManifest, line: Line): Character {
  const c = clip.characters.find((c) => c.id === line.characterId);
  if (!c) throw new Error(`Line ${line.id} names unknown character ${line.characterId}`);
  return c;
}

export function activeLine(clip: ClipManifest, tMs: number): Line | undefined {
  return clip.lines.find((l) => tMs >= l.startMs && tMs <= l.endMs);
}
