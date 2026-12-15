import { $ } from './app';
import { CATEGORIES } from './clip';
import { h } from './dom';
import type { LibraryEntry } from './library';

export interface ClipsActions {
  play(id: string): void;
  edit(id: string): void;
  exportClip(id: string): void;
  remove(e: LibraryEntry): void;
  favourite(id: string, on: boolean): void;
  importFolder(): void;
  importVideo(): void;
  importing: boolean;
}

const filters = { q: '', language: '', roles: '', length: '', rating: '', category: '', favOnly: false };

const LENGTHS: Record<string, [number, number]> = { short: [0, 30_000], medium: [30_000, 60_000], long: [60_000, Infinity] };

function matches(e: LibraryEntry): boolean {
  const f = filters;
  if (f.q && !e.title.toLowerCase().includes(f.q.toLowerCase())) return false;
  if (f.language && e.language !== f.language) return false;
  if (f.rating && e.ageRating !== f.rating) return false;
  if (f.category && e.category !== f.category) return false;
  if (f.favOnly && !e.favourite) return false;
  if (f.roles && (f.roles === '4' ? e.roles < 4 : e.roles !== Number(f.roles))) return false;
  if (f.length) {
    const [a, b] = LENGTHS[f.length];
    if (e.durationMs < a || e.durationMs >= b) return false;
  }
  return true;
}

const dur = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}`;

export function renderClips(entries: LibraryEntry[], actions: ClipsActions): void {
  const languages = [...new Set(entries.map((e) => e.language))].sort();
  const sel = (key: keyof typeof filters, label: string, options: [string, string][]) =>
    h(
      'select',
      {
        title: label,
        onchange: (ev: Event) => {
          (filters as Record<string, unknown>)[key] = (ev.target as HTMLSelectElement).value;
          renderList(entries, actions);
        },
      },
      h('option', { value: '' }, label),
      options.map(([v, t]) => h('option', { value: v, selected: filters[key] === v }, t)),
    );

  $('clipsTools').replaceChildren(
    h('input', {
      type: 'search',
      placeholder: 'Search titles',
      value: filters.q,
      oninput: (ev: Event) => {
        filters.q = (ev.target as HTMLInputElement).value;
        renderList(entries, actions);
      },
    }),
    sel('category', 'Any category', CATEGORIES.map((c) => [c, c])),
    sel('language', 'Any language', languages.map((l) => [l, l])),
    sel('roles', 'Any roles', [['1', '1 role'], ['2', '2 roles'], ['3', '3 roles'], ['4', '4+ roles']]),
    sel('length', 'Any length', [['short', 'Under 30 s'], ['medium', '30–60 s'], ['long', 'Over 60 s']]),
    sel('rating', 'Any rating', [['everyone', 'Everyone'], ['teen', 'Teen'], ['mature', 'Mature']]),
    h(
      'label',
      {},
      h('input', {
        type: 'checkbox',
        checked: filters.favOnly,
        onchange: (ev: Event) => {
          filters.favOnly = (ev.target as HTMLInputElement).checked;
          renderList(entries, actions);
        },
      }),
      ' Favourites',
    ),
    h('button', { onclick: actions.importFolder }, 'Import clip folder…'),
    h('button', { class: 'primary', disabled: actions.importing, onclick: actions.importVideo }, 'Import a video'),
  );
  renderList(entries, actions);
}

function renderList(entries: LibraryEntry[], actions: ClipsActions): void {
  const shown = entries.filter(matches);
  const list = $('clipsList');
  if (!entries.length) {
    list.replaceChildren(h('p', { class: 'muted' }, 'No clips yet. Click "Import a video" and any video with talking becomes a playable clip.'));
    return;
  }
  if (!shown.length) {
    list.replaceChildren(h('p', { class: 'muted' }, 'No clips match these filters.'));
    return;
  }
  list.replaceChildren(
    ...shown.map((e) =>
      h(
        'div',
        { class: 'clip-card' },
        h(
          'div',
          { class: 'clip-card-head' },
          h('b', {}, e.title),
          h(
            'button',
            { class: `small fav${e.favourite ? ' on' : ''}`, title: 'Favourite', onclick: () => actions.favourite(e.id, !e.favourite) },
            e.favourite ? '★' : '☆',
          ),
        ),
        h('p', { class: 'muted' }, `${e.source === 'builtin' ? 'Built-in · ' : ''}${e.category} · ${e.roles} role${e.roles === 1 ? '' : 's'} · ${dur(e.durationMs)} · ${e.language} · ${e.ageRating}`),
        e.credit ? h('p', { class: 'credit' }, e.credit) : null,
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'primary small', onclick: () => actions.play(e.id) }, 'Play solo'),
          h('button', { class: 'small', onclick: () => actions.edit(e.id) }, 'Edit'),
          h('button', { class: 'small', onclick: () => actions.exportClip(e.id) }, 'Export'),
          e.source === 'builtin' ? null : h('button', { class: 'small', onclick: () => actions.remove(e) }, 'Delete'),
        ),
      ),
    ),
  );
}
