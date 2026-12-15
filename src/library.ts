// Local clip library in IndexedDB: the stand-in for the Steam Workshop until the Steam build.
// Clips are stored as their files, and are validated again every time they are loaded.

import { builtInEntries, builtInFiles, isBuiltIn, setBuiltInFavourite } from './builtin';
import type { ClipManifest } from './clip';

export interface LibraryEntry {
  id: string;
  title: string;
  language: string;
  ageRating: string;
  category: string;
  roles: number;
  durationMs: number;
  addedAt: number;
  favourite: boolean;
  source: 'made' | 'imported' | 'auto' | 'builtin';
  /** Licence credit to show with the clip. */
  credit?: string;
}

interface Stored extends LibraryEntry {
  files: Record<string, Blob>;
}

const DB = 'overdub';
const STORE = 'clips';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: 'id' });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbPromise;
}

async function store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return (await db()).transaction(STORE, mode).objectStore(STORE);
}

export async function listClips(): Promise<LibraryEntry[]> {
  const all = (await req((await store('readonly')).getAll())) as Stored[];
  const mine = all.map(({ files: _files, ...entry }) => entry).sort((a, b) => b.addedAt - a.addedAt);
  // Built-in clips come first; a saved edit of one (same id) replaces it.
  return [...builtInEntries().filter((b) => !mine.some((m) => m.id === b.id)), ...mine];
}

export async function saveClip(m: ClipManifest, files: Map<string, Blob>, source: LibraryEntry['source']): Promise<void> {
  const existing = (await req((await store('readonly')).get(m.id))) as Stored | undefined;
  const entry: Stored = {
    id: m.id,
    title: m.title,
    language: m.language,
    ageRating: m.ageRating,
    category: m.category ?? 'Other',
    credit: m.credit,
    roles: m.characters.length,
    durationMs: m.durationMs,
    addedAt: Date.now(),
    favourite: existing?.favourite ?? false,
    source: existing?.source ?? source,
    files: Object.fromEntries(files),
  };
  await req((await store('readwrite')).put(entry));
}

export async function getClipFiles(id: string): Promise<Map<string, Blob> | null> {
  const s = (await req((await store('readonly')).get(id))) as Stored | undefined;
  return s ? new Map(Object.entries(s.files)) : builtInFiles(id);
}

export async function setFavourite(id: string, favourite: boolean): Promise<void> {
  const os = await store('readwrite');
  const s = (await req(os.get(id))) as Stored | undefined;
  if (s) await req(os.put({ ...s, favourite }));
  else if (isBuiltIn(id)) setBuiltInFavourite(id, favourite);
}

export async function deleteClip(id: string): Promise<void> {
  await req((await store('readwrite')).delete(id));
}

type DirHandle = {
  getDirectoryHandle(name: string, o: { create: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, o: { create: boolean }): Promise<{ createWritable(): Promise<{ write(b: Blob): Promise<void>; close(): Promise<void> }> }>;
};

/** Writes the clip as a folder (Chrome/Edge folder picker), or downloads its files one by one elsewhere. */
export async function exportFolder(files: Map<string, Blob>, title: string): Promise<string> {
  const folder = title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'clip';
  const picker = (window as unknown as { showDirectoryPicker?: (o: object) => Promise<DirHandle> }).showDirectoryPicker;
  if (picker) {
    const root = await picker({ mode: 'readwrite' });
    const dir = await root.getDirectoryHandle(folder, { create: true });
    for (const [path, blob] of files) {
      const parts = path.split('/');
      let d = dir;
      for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
      const w = await (await d.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
      await w.write(blob);
      await w.close();
    }
    return `Saved to the folder "${folder}".`;
  }
  for (const [path, blob] of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${folder}__${path.replace(/\//g, '__')}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  return 'Downloaded the clip files. Put them in one folder, renaming "__" back to "/".';
}
