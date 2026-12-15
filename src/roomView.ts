import { $, app } from './app';
import { h } from './dom';
import type { Phase } from './net/protocol';
import { REACTIONS } from './stage';
import type { Room } from './room';

export const PHASE_LABEL: Record<Phase, string> = {
  lobby: 'Lobby',
  casting: 'Casting',
  download: 'Download',
  recording: 'Recording',
  sync: 'Syncing',
  premiere: 'Premiere',
  vote: 'Vote',
  results: 'Results',
};

export interface RoomActions {
  pickClip(): void;
  useDemo(): void;
  library: { id: string; title: string; roles: number }[];
  useLibrary(id: string): void;
}

const secs = (ms: number | null) => (ms === null ? '' : `${Math.max(0, Math.ceil(ms / 1000))} s`);

export function renderRoom(room: Room, actions: RoomActions): void {
  const s = room.state;
  $('roomCode').textContent = room.net.code;
  $('phaseLabel').textContent = PHASE_LABEL[s.phase];

  const inBooth = s.phase === 'recording' && room.myLines().length > 0 && !room.submitted;
  $('booth').hidden = !inBooth;
  $('premiere').hidden = true;
  const panel = $('roomPanel');
  panel.hidden = inBooth;
  if (inBooth) return;

  // Keep a half-typed chat message across re-renders.
  const typed = (document.getElementById('chatInput') as HTMLInputElement | null)?.value ?? '';
  const hadFocus = document.activeElement?.id === 'chatInput';
  panel.replaceChildren(...content(room, actions));
  const chat = document.getElementById('chatInput') as HTMLInputElement | null;
  if (chat) {
    chat.value = typed;
    if (hadFocus) chat.focus();
  }
}

/** Countdown text refreshed every frame without rebuilding the panel. */
export function tickRoom(room: Room): void {
  const el = document.getElementById('countdown');
  if (!el) return;
  const s = room.state;
  const t = s.phase === 'recording' ? room.until(s.recordEndsAt) : s.phase === 'premiere' ? room.until(s.premiereAt) : s.phase === 'vote' ? room.until(s.voteEndsAt) : null;
  el.textContent = s.phase === 'premiere' ? (t !== null && t > 0 ? `Starts in ${secs(t)}` : 'Now showing') : t !== null ? `${secs(t)} left` : '';
}

function playerList(room: Room): HTMLElement {
  const s = room.state;
  const status = (id: string): string => {
    if (s.phase === 'download') return s.clipReady.includes(id) ? '✓ clip ready' : '… downloading';
    if (s.phase === 'recording') return !room.castPlayers().includes(id) ? 'spectating' : s.done.includes(id) ? '✓ done' : '● recording';
    if (s.phase === 'sync') return s.takesReady.includes(id) ? '✓ ready' : '… syncing';
    if (s.phase === 'vote') return s.votes[id] ? '✓ voted' : '';
    const roles = s.clip?.characters.filter((c) => s.cast[c.id] === id).map((c) => c.name) ?? [];
    return roles.length ? roles.join(', ') : s.phase === 'casting' ? 'spectating' : '';
  };
  return h(
    'ul',
    { class: 'players' },
    room.net.peers.map((p) =>
      h(
        'li',
        {},
        h('span', { class: 'pname' }, p.name, p.id === room.hostId ? ' ★' : '', p.id === room.selfId ? ' (you)' : ''),
        h('span', { class: 'muted' }, status(p.id)),
      ),
    ),
  );
}

function content(room: Room, actions: RoomActions): Node[] {
  const s = room.state;
  const host = room.isHost;
  const out: Node[] = [];
  const header = (title: string, sub?: string) => {
    out.push(h('h2', {}, title));
    if (sub) out.push(h('p', { class: 'muted' }, sub));
  };

  switch (s.phase) {
    case 'lobby': {
      header(`Round ${s.round}`, `Invite code ${room.net.code}. Up to 8 players.`);
      out.push(h('p', {}, 'Clip: ', h('b', {}, s.clip?.title ?? '—')));
      if (s.clip) out.push(h('p', { class: 'muted' }, `${s.clip.characters.length} roles · ${(s.clip.durationMs / 1000).toFixed(0)} s`));
      if (host) {
        out.push(
          actions.library.length
            ? h(
                'select',
                {
                  class: 'wide-select',
                  onchange: (e: Event) => {
                    const id = (e.target as HTMLSelectElement).value;
                    if (id) actions.useLibrary(id);
                  },
                },
                h('option', { value: '' }, 'Pick from your library…'),
                actions.library.map((c) => h('option', { value: c.id, selected: s.clip?.id === c.id }, `${c.title} (${c.roles} roles)`)),
              )
            : h('span'),
          h('div', { class: 'row' }, h('button', { onclick: actions.pickClip }, 'Load clip folder…'), h('button', { onclick: actions.useDemo }, 'Demo clip')),
          h('button', { class: 'primary wide', disabled: !s.clip, onclick: () => room.openCasting() }, 'Cast roles →'),
        );
      } else out.push(h('p', { class: 'hint' }, 'Waiting for the host to pick a clip.'));
      break;
    }
    case 'casting': {
      header('Casting', host ? 'Give every role to a player. One player can hold several; anyone uncast spectates.' : 'The host is handing out roles.');
      for (const c of (s.clip?.characters ?? []).filter((ch) => ch.lines > 0)) {
        const pick = host
          ? h(
              'select',
              { onchange: (e: Event) => room.setCast(c.id, (e.target as HTMLSelectElement).value) },
              h('option', { value: '' }, '— choose —'),
              room.net.peers.map((p) => h('option', { value: p.id, selected: s.cast[c.id] === p.id }, p.name)),
            )
          : h('b', {}, s.cast[c.id] ? room.name(s.cast[c.id]) : '—');
        out.push(h('div', { class: 'cast-row' }, h('span', {}, h('b', {}, c.name), h('span', { class: 'muted' }, ` · ${c.lines} lines`)), pick));
      }
      if (host)
        out.push(
          h(
            'div',
            { class: 'row' },
            h('button', { onclick: () => room.autoCast() }, 'Auto-cast'),
            h('button', { class: 'primary', disabled: !room.canStart(), onclick: () => room.startRound() }, 'Start round →'),
          ),
        );
      break;
    }
    case 'download':
      header('Getting the clip', 'Everyone downloads the clip and checks it matches the host’s copy.');
      if (room.downloadPct !== null && room.downloadPct < 100)
        out.push(h('div', { class: 'progress' }, h('div', { style: `width:${room.downloadPct}%` })), h('p', { class: 'muted' }, `${room.downloadPct}%`));
      break;
    case 'recording': {
      const waiting = room.castPlayers().filter((id) => room.present().includes(id) && !s.done.includes(id));
      header(
        'Green room',
        room.myLines().length ? 'Your takes are in. Nobody hears anything until the premiere.' : 'You are spectating this round.',
      );
      out.push(h('p', {}, waiting.length ? `Waiting for ${waiting.map((id) => room.name(id)).join(', ')}` : 'Everyone is done.'), h('p', { id: 'countdown', class: 'muted' }));
      out.push(chatBox(room));
      break;
    }
    case 'sync':
      header('Preparing the premiere', 'Sending every take to everyone and syncing clocks.');
      break;
    case 'premiere':
      header('Premiere');
      out.push(
        h('p', { id: 'countdown', class: 'countdown' }),
        h('div', { class: 'row reactions-row' }, REACTIONS.map((r, i) => h('button', { title: `Key ${i + 1}`, onclick: () => room.react(i) }, r))),
        h('p', { class: 'hint' }, 'Keys 1–5 send reactions to everyone.'),
      );
      break;
    case 'vote': {
      const options = room.candidatesFor(room.selfId);
      header('Best Voice', options.length ? 'Who gave the best performance?' : 'Nobody else performed, so there is nothing to vote on.');
      for (const id of options) {
        const roles = s.clip?.characters.filter((c) => s.cast[c.id] === id).map((c) => c.name).join(', ');
        out.push(h('button', { class: `wide vote${s.votes[room.selfId] === id ? ' chosen' : ''}`, onclick: () => room.vote(id) }, `${room.name(id)} — ${roles}`));
      }
      out.push(h('p', { id: 'countdown', class: 'muted' }));
      break;
    }
    case 'results': {
      header('Results', s.clip?.title);
      out.push(
        h(
          'table',
          { class: 'results' },
          h('thead', {}, h('tr', {}, ['', 'Player', 'Votes', 'Dub Score', 'Reactions'].map((t) => h('th', {}, t)))),
          h(
            'tbody',
            {},
            (s.results ?? []).map((r, i) =>
              h(
                'tr',
                {},
                h('td', {}, i + 1),
                h('td', {}, h('b', {}, r.name), r.titles.map((t) => h('span', { class: 'title-badge' }, t))),
                h('td', {}, r.votes),
                h('td', {}, r.dubScore),
                h('td', {}, r.reactions),
              ),
            ),
          ),
        ),
      );
      if (host) out.push(h('button', { class: 'primary wide', onclick: () => room.nextRound() }, 'Next clip →'));
      else out.push(h('p', { class: 'hint' }, 'The host starts the next clip.'));
      break;
    }
  }

  out.push(h('h3', {}, 'Players'), playerList(room));
  if (!app.engine.latencyCalibrated) out.push(h('p', { class: 'hint' }, 'Tip: run the mic check in the booth’s "Mic and timing" before recording.'));
  return out;
}

function chatBox(room: Room): HTMLElement {
  const send = (e: Event) => {
    e.preventDefault();
    const input = document.getElementById('chatInput') as HTMLInputElement;
    room.say(input.value);
    input.value = '';
  };
  return h(
    'div',
    { class: 'chat' },
    h('div', { class: 'chat-log' }, room.chat.slice(-30).map((c) => h('div', {}, h('b', {}, c.name, ': '), c.text))),
    h('form', { onsubmit: send }, h('input', { id: 'chatInput', placeholder: 'Say something…', maxLength: 200, autocomplete: 'off' })),
  );
}
