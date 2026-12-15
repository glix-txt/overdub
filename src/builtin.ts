// Clips that ship with the site, so every player has something to play without importing anything.
// Only clips we have the rights to: each carries its licence credit, which is shown wherever the clip is.

import type { LibraryEntry } from './library';

interface BuiltIn extends LibraryEntry {
  folder: string;
  files: string[];
}

export const BUILT_IN: readonly BuiltIn[] = [
  {
    id: 'builtin-tears-of-steel-argument',
    title: 'Tears of Steel: The Argument',
    language: 'en',
    ageRating: 'everyone',
    category: 'Sci-fi',
    roles: 2,
    durationMs: 25_000,
    addedAt: 0,
    favourite: false,
    source: 'builtin',
    credit: 'Tears of Steel © Blender Foundation | mango.blender.org | CC BY 3.0',
    folder: 'tears-of-steel',
    files: ['clip.json', 'video.mp4', 'backing.wav', 'voices.wav', 'portraits/celia.webp', 'portraits/thom.webp'],
  },
];

const FAV_KEY = 'overdub.builtinFavourites';

function favourites(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FAV_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

export function builtInEntries(): LibraryEntry[] {
  const fav = favourites();
  return BUILT_IN.map(({ folder: _folder, files: _files, ...e }) => ({ ...e, favourite: fav.has(e.id) }));
}

export function isBuiltIn(id: string): boolean {
  return BUILT_IN.some((b) => b.id === id);
}

export function setBuiltInFavourite(id: string, on: boolean): void {
  const fav = favourites();
  if (on) fav.add(id);
  else fav.delete(id);
  localStorage.setItem(FAV_KEY, JSON.stringify([...fav]));
}

/** Downloads a built-in clip's files from the site (the browser caches them after the first time). */
export async function builtInFiles(id: string): Promise<Map<string, Blob> | null> {
  const b = BUILT_IN.find((x) => x.id === id);
  if (!b) return null;
  const base = `${import.meta.env.BASE_URL}clips/${b.folder}/`;
  const blobs = await Promise.all(
    b.files.map(async (f) => {
      const r = await fetch(base + f);
      if (!r.ok) throw new Error(`Couldn't download "${b.title}" (${f}: ${r.status}).`);
      return [f, await r.blob()] as const;
    }),
  );
  return new Map(blobs);
}
