import { $, app, clock } from './app';
import { activeLine, characterOf, lineText, type Line } from './clip';

export const REACTIONS = ['👏', '😂', '😱', '🔥', '🍪'];

let captionId: string | null = null;

export function resetStage(): void {
  captionId = null;
  $('caption').hidden = true;
}

/** Draws the picture, cue light, caption and mic meter for clip time `t` (null = idle at `idleMs`). */
export function renderStage(t: number | null, idleMs: number, recLine?: Line): void {
  const clip = app.bundle.manifest;
  app.bundle.media.render(t ?? idleMs, t !== null);

  const cue = $('cue');
  if (recLine && t !== null) {
    const state = t < recLine.startMs ? 'ready' : t <= recLine.endMs ? 'live' : '';
    cue.className = `cue ${state}`;
    cue.textContent = state === 'ready' ? 'GET READY' : state === 'live' ? '● REC' : 'TAIL';
  } else {
    cue.className = 'cue';
    cue.textContent = clock ? (clock.kind === 'premiere' ? 'PREMIERE' : 'PLAYBACK') : 'IDLE';
  }

  const active = t !== null && clock?.kind !== 'record' ? activeLine(clip, t) : undefined;
  if ((active?.id ?? null) !== captionId) {
    captionId = active?.id ?? null;
    $('caption').hidden = !active;
    if (active) {
      const ch = characterOf(clip, active);
      app.bundle.media.drawPortrait($<HTMLCanvasElement>('captionPortrait'), ch);
      $('captionName').textContent = ch.name;
      $('captionText').textContent = lineText(clip, active);
    }
  }

  $('meterFill').style.width = `${Math.min(100, app.engine.level * 100)}%`;
}

export function showReaction(i: number): void {
  const el = document.createElement('div');
  el.className = 'reaction';
  el.textContent = REACTIONS[i] ?? '';
  el.style.left = `${10 + Math.random() * 80}%`;
  $('reactions').append(el);
  setTimeout(() => el.remove(), 1900);
}
