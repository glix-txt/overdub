import './style.css';
import { $, app, clipMsNow, clock, fmtDelta, playRange, setStatus, stopPlayback } from './app';
import { AudioEngine, type NoiseMode } from './audio';
import { Booth, boothSettings } from './booth';
import { calibrate } from './calibration';
import { characterOf } from './clip';
import { ClipError, demoBundle, filesFromFolder, loadClipFolder, validateManifest, type ClipBundle, type StageEls } from './clipBundle';
import { renderClips } from './clipsView';
import { h } from './dom';
import { Editor } from './editor/editor';
import { deleteClip, exportFolder, getClipFiles, listClips, saveClip, setFavourite, type LibraryEntry } from './library';
import { RelayTransport, type Transport } from './net/transport';
import { P2PTransport } from './net/p2p';
import { scheduleMix } from './playback';
import { Room } from './room';
import { renderRoom, tickRoom } from './roomView';
import { dubScore } from './scoring';
import { renderStage, resetStage, showReaction } from './stage';
import { encodeWav } from './wav';

let mode: 'hub' | 'solo' | 'room' = 'hub';
type HubTab = 'play' | 'clips' | 'make';
const HUB_TABS: HubTab[] = ['play', 'clips', 'make'];
let hubTab: HubTab = 'play';
let returnTab: HubTab = 'play';
let library: LibraryEntry[] = [];
let soloView: 'booth' | 'premiere' = 'booth';
let room: Room | null = null;
let booth: Booth;
let reactionCount = 0;
const els: StageEls = { canvas: $<HTMLCanvasElement>('stage'), container: $('stageMedia') };

// ---------- clip loading ----------

function setBundle(b: ClipBundle): void {
  if (app.bundle && app.bundle !== b) app.bundle.media.dispose();
  app.bundle = b;
  b.media.show();
  resetStage();
  $('soloClipTitle').textContent = b.manifest.title;
  $('clipCredit').textContent = b.manifest.credit ?? '';
  $('clipCredit').hidden = !b.manifest.credit;
  if (b.warnings.length) setStatus(b.warnings.join(' '));
}

async function useDemo(): Promise<ClipBundle> {
  if (!app.bundle || app.bundle.custom) setBundle(await demoBundle(app.engine.ctx, els));
  return app.bundle;
}

async function loadFiles(files: Map<string, Blob>): Promise<ClipBundle> {
  const b = await loadClipFolder(app.engine.ctx, files, els);
  stopPlayback();
  setBundle(b);
  return b;
}

/** Folder picker: solo loads straight into the booth; a room host announces the clip. */
function pickClip(): void {
  const input = $<HTMLInputElement>('clipFolder');
  input.value = '';
  input.onchange = async () => {
    if (!input.files?.length) return;
    setStatus('Checking the clip…');
    try {
      const b = await loadFiles(filesFromFolder(input.files));
      setStatus(`Loaded "${b.manifest.title}".${b.warnings.length ? ' ' + b.warnings.join(' ') : ''}`);
      afterClipChange();
    } catch (e) {
      setStatus(e instanceof ClipError ? `This clip can't be used: ${e.problems.slice(0, 4).join(' ')}` : `Could not load the clip: ${(e as Error).message}`);
    }
  };
  input.click();
}

function afterClipChange(): void {
  if (mode === 'solo') {
    booth.configure(soloBoothOptions());
    renderSolo();
  } else if (room?.isHost) room.setClip(app.bundle);
}

// ---------- solo ----------

function soloBoothOptions() {
  return {
    lines: app.bundle.manifest.lines,
    mode: 'solo' as const,
    otherRefs: (except: string) => (boothSettings.hearOthers ? booth.chosenRefs(except) : []),
  };
}

function renderSolo(): void {
  $('booth').hidden = soloView !== 'booth';
  $('premiere').hidden = soloView !== 'premiere';
  $('roomPanel').hidden = true;
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === soloView));
  if (soloView === 'booth') booth.render();
  else renderSoloPremiere();
}

function setSoloView(v: typeof soloView): void {
  if (booth.busy) return;
  stopPlayback();
  soloView = v;
  setStatus('');
  renderSolo();
}

function renderSoloPremiere(): void {
  const clip = app.bundle.manifest;
  const rows = clip.lines.map((l, i) => {
    const t = booth.chosen(l.id);
    const list = booth.takes.get(l.id) ?? [];
    const cells = t
      ? [`#${list.indexOf(t) + 1}${t.starred ? ' ★' : ''}`, String(t.score.score), fmtDelta(t.score.startDeltaMs), fmtDelta(t.score.endDeltaMs)]
      : ['–', '0', '–', '–'];
    const tr = document.createElement('tr');
    for (const c of [`${i + 1}. ${characterOf(clip, l).name}`, ...cells]) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.append(td);
    }
    return tr;
  });
  $('resultRows').replaceChildren(...rows);
  $('dubScore').textContent = String(dubScore(clip.lines, (l) => booth.chosen(l.id)?.score.score));
}

async function playSoloPremiere(): Promise<void> {
  if (booth.busy) return;
  reactionCount = 0;
  $('reactionCount').textContent = '';
  if (await playRange(booth.chosenRefs(), 0, app.bundle.manifest.durationMs / 1000, 'premiere')) setStatus('Premiere over.');
}

async function exportMix(): Promise<void> {
  const { backing, manifest } = app.bundle;
  const sr = backing.sampleRate;
  const dur = manifest.durationMs / 1000;
  const oc = new OfflineAudioContext(2, Math.ceil(dur * sr), sr);
  scheduleMix(oc, oc.destination, backing, booth.chosenRefs(), 0, 0, dur);
  const url = URL.createObjectURL(encodeWav(await oc.startRendering()));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${manifest.title.replace(/\W+/g, '-').toLowerCase()}-dub.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- rooms ----------

function renderCurrentRoom(): void {
  if (room && mode === 'room')
    renderRoom(room, {
      pickClip,
      useDemo: () => void useDemo().then(afterClipChange),
      library,
      useLibrary: (id) => void loadFromLibrary(id).then((ok) => ok && afterClipChange()),
    });
}

/** Loads a library clip as the current clip (validated again on the way in). */
async function loadFromLibrary(id: string): Promise<boolean> {
  const files = await getClipFiles(id);
  if (!files) return false;
  try {
    await loadFiles(files);
    return true;
  } catch (e) {
    setStatus(e instanceof ClipError ? `This clip can't be used: ${e.problems.slice(0, 3).join(' ')}` : (e as Error).message);
    return false;
  }
}

async function enterRoom(kind: 'create' | 'join'): Promise<void> {
  const name = $<HTMLInputElement>('playerName').value.trim() || 'Player';
  const code = $<HTMLInputElement>('joinCode').value.trim();
  if (kind === 'join' && code.length !== 4) return void ($('hubError').textContent = 'Enter the 4-letter invite code.');
  if (!(await boot())) return;
  try {
    library = await listClips();
    // Direct browser-to-browser by default (works on static hosting); the relay needs server/serve.mjs.
    const net: Transport =
      import.meta.env.VITE_TRANSPORT === 'relay'
        ? await RelayTransport.connect(RelayTransport.defaultUrl(), { t: kind, name, code })
        : await P2PTransport.connect({ t: kind, name, code });
    mode = 'room';
    showApp();
    room = new Room(net, booth, {
      render: renderCurrentRoom,
      loadDemo: useDemo,
      loadFiles,
      left: (reason) => leave(reason),
    });
    renderCurrentRoom();
  } catch (e) {
    $('hubError').textContent = (e as Error).message;
  }
}

function leave(reason = ''): void {
  room?.leave();
  room = null;
  stopPlayback();
  mode = 'hub';
  $('app').hidden = true;
  setHubTab(returnTab);
  returnTab = 'play';
  $('roomBar').hidden = true;
  $('tabs').hidden = true;
  $('leave').hidden = true;
  $('hubError').textContent = reason;
}

// ---------- shared setup ----------

async function boot(): Promise<boolean> {
  if (app.engine) return true;
  $('hubError').textContent = 'Setting up audio…';
  try {
    app.engine = await AudioEngine.create();
    setBundle(await demoBundle(app.engine.ctx, els));
  } catch (err) {
    $('hubError').textContent = `Could not open the microphone: ${(err as Error).message}`;
    return false;
  }
  $('hubError').textContent = '';
  booth = new Booth();
  bindMicSettings();
  renderLatency();
  void fillDevices();
  requestAnimationFrame(frame);
  if (import.meta.env.DEV) Object.assign(window, { __overdub: { app, get room() { return room; }, booth, loadFiles, afterClipChange, importVideo } });
  return true;
}

function showApp(): void {
  $('hub').hidden = true;
  $('clipsScreen').hidden = true;
  $('editorScreen').hidden = true;
  $('hubTabs').hidden = true;
  $('app').hidden = false;
  $('leave').hidden = false;
  $('tabs').hidden = mode !== 'solo';
  $('roomBar').hidden = mode !== 'room';
}

function frame(): void {
  const t = clipMsNow();
  const boothShown = !$('booth').hidden;
  renderStage(t, boothShown ? (booth.line?.startMs ?? 0) : 0, clock?.kind === 'record' ? booth.line : undefined);
  if (boothShown) booth.frame(t);
  if (room) tickRoom(room);
  requestAnimationFrame(frame);
}

function renderLatency(): void {
  $<HTMLInputElement>('latency').value = String(app.engine.latencyMs);
  $('latencyState').textContent = app.engine.latencyCalibrated ? '(measured)' : '(estimate: run the mic check)';
}

async function fillDevices(): Promise<void> {
  const sel = $<HTMLSelectElement>('device');
  const mics = await app.engine.listMics();
  sel.replaceChildren(
    ...mics.map((m, i) => {
      const o = document.createElement('option');
      o.value = m.deviceId;
      o.textContent = m.label || `Microphone ${i + 1}`;
      return o;
    }),
  );
  const current = app.engine.deviceId ?? mics.find((m) => m.deviceId === 'default')?.deviceId;
  if (current) sel.value = current;
}

async function runCalibration(): Promise<void> {
  if (booth.busy) return;
  stopPlayback();
  booth.busy = true;
  booth.render();
  $('calibResult').textContent = 'Listening… 8 clicks.';
  try {
    const r = await calibrate(app.engine);
    if (!r) $('calibResult').textContent = 'Not enough clicks were heard. Raise the gain or move closer, then try again.';
    else {
      app.engine.setLatency(r.latencyMs, true);
      renderLatency();
      $('calibResult').textContent = `Latency ${r.latencyMs} ms from ${r.hits}/${r.clicks} clicks (spread ${r.spreadMs} ms${r.spreadMs > 40 ? ': inconsistent, try again' : ''}).`;
    }
  } finally {
    booth.busy = false;
    booth.render();
  }
}

function bindMicSettings(): void {
  const engine = app.engine;
  $('calibrate').onclick = () => void runCalibration();
  $<HTMLSelectElement>('device').onchange = (e) => void engine.setMicOptions(undefined, (e.target as HTMLSelectElement).value);
  $<HTMLSelectElement>('noise').onchange = (e) => void engine.setMicOptions((e.target as HTMLSelectElement).value as NoiseMode);
  $<HTMLInputElement>('gain').oninput = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    engine.setGainPercent(v);
    $('gainVal').textContent = `${v}%`;
  };
  $<HTMLInputElement>('monitor').onchange = (e) => engine.setMonitor((e.target as HTMLInputElement).checked);
  $<HTMLInputElement>('hearOthers').onchange = (e) => (boothSettings.hearOthers = (e.target as HTMLInputElement).checked);
  $<HTMLInputElement>('guide').onchange = (e) => (boothSettings.guide = (e.target as HTMLInputElement).checked);
  $<HTMLInputElement>('runIn').onchange = (e) => (boothSettings.runIn = Math.max(0, Number((e.target as HTMLInputElement).value) || 0));
  $<HTMLInputElement>('latency').onchange = (e) => {
    engine.setLatency(Number((e.target as HTMLInputElement).value) || 0, false);
    renderLatency();
  };
}

// ---------- hub tabs: Play, Clips, Make ----------

function setHubTab(t: HubTab): void {
  hubTab = t;
  $('hubTabs').hidden = false;
  $('hub').hidden = t !== 'play';
  $('clipsScreen').hidden = t !== 'clips';
  $('editorScreen').hidden = t !== 'make';
  document.querySelectorAll<HTMLButtonElement>('.hubtab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  if (t === 'clips') void refreshClips();
}

const clipsStatus = (t: string) => ($('clipsStatus').textContent = t);

async function refreshClips(): Promise<void> {
  library = await listClips();
  renderClips(library, {
    play: async (id) => {
      if (!(await boot()) || !(await loadFromLibrary(id))) return;
      returnTab = 'clips';
      startSolo();
    },
    edit: async (id) => {
      const files = await getClipFiles(id);
      if (!files) return;
      setHubTab('make');
      await editor.open(files);
    },
    exportClip: async (id) => {
      const files = await getClipFiles(id);
      const e = library.find((x) => x.id === id);
      if (files && e) clipsStatus(await exportFolder(files, e.title).catch((err) => `Export cancelled: ${(err as Error).message}`));
    },
    remove: async (e) => {
      if (!confirm(`Delete "${e.title}" from your library? This can't be undone.`)) return;
      await deleteClip(e.id);
      clipsStatus(`Deleted "${e.title}".`);
      void refreshClips();
    },
    favourite: async (id, on) => {
      await setFavourite(id, on);
      void refreshClips();
    },
    importVideo: () => void importVideo(),
    importing,
    importFolder: () => {
      const input = $<HTMLInputElement>('clipFolder');
      input.value = '';
      input.onchange = async () => {
        if (!input.files?.length) return;
        const all = filesFromFolder(input.files);
        const mf = all.get('clip.json');
        if (!mf) return clipsStatus('No clip.json at the top of that folder.');
        let raw: unknown;
        try {
          raw = JSON.parse(await mf.text());
        } catch {
          return clipsStatus('clip.json is not valid JSON.');
        }
        const { manifest: m, problems } = validateManifest(raw, all);
        if (!m) return clipsStatus(`This clip can't be imported: ${problems.slice(0, 3).join(' ')}`);
        const keep = new Map<string, Blob>([['clip.json', mf]]);
        for (const p of [m.video, m.backing, m.guide, ...m.characters.map((c) => c.portrait)]) if (p) keep.set(p, all.get(p)!);
        await saveClip(m, keep, 'imported');
        clipsStatus(`Imported "${m.title}".`);
        void refreshClips();
      };
      input.click();
    },
  });
}

// ---------- one-step import: video in, playable clip out ----------

let importing = false;

function pickVideo(): Promise<File | null> {
  const input = $<HTMLInputElement>('videoPick');
  input.value = '';
  return new Promise((resolve) => {
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
}

/** Sends a video to the clip helper and saves the finished clip to the library. Returns its files. */
async function importVideo(file?: File | null, openAfter: 'card' | 'editor' = 'card'): Promise<Map<string, Blob> | null> {
  if (importing) return null;
  file ??= await pickVideo();
  if (!file) return null;
  importing = true;
  if (openAfter === 'card') setHubTab('clips');
  const box = $('importBox');
  box.hidden = false;
  const show = (...nodes: (Node | string)[]) => box.replaceChildren(h('b', {}, file!.name), ...nodes);
  const bar = h('div', { class: 'progress' }, h('div', { style: 'width:0%' }));
  const stage = h('p', { class: 'muted' }, 'Starting…');
  show(stage, bar);
  if (openAfter === 'editor') $('edStatus').textContent = `Creating a clip from ${file.name}…`;
  try {
    const { autoCreateClip } = await import('./autoClip');
    const { files, notes } = await autoCreateClip(file, (s, p, detail) => {
      stage.textContent = `${s}… ${Math.round(p * 100)}%${detail ? ` (${detail})` : ''}`;
      (bar.firstChild as HTMLElement).style.width = `${Math.round(p * 100)}%`;
      if (openAfter === 'editor') $('edStatus').textContent = `${s}… ${Math.round(p * 100)}%`;
    });
    const raw = JSON.parse(await files.get('clip.json')!.text());
    const { manifest: m, problems } = validateManifest(raw, files);
    if (!m) throw new Error(`The helper made an invalid clip: ${problems[0]}`);
    await saveClip(m, files, 'auto');
    show(
      h('p', {}, `Ready: "${m.title}". ${notes.join(' ')}`),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'primary', onclick: async () => (await boot()) && (await loadFromLibrary(m.id)) && ((returnTab = 'clips'), startSolo()) }, 'Play solo'),
        h('button', { onclick: async () => (setHubTab('make'), await editor.open(files)) }, 'Fix names or lines'),
        h('button', { onclick: () => (box.hidden = true) }, 'Close'),
      ),
    );
    if (openAfter === 'editor') await editor.open(files);
    return files;
  } catch (e) {
    const msg = (e as Error).message || 'The import failed.';
    console.error(e);
    show(h('p', { class: 'error' }, msg), h('button', { onclick: () => (box.hidden = true) }, 'Close'));
    if (openAfter === 'editor') $('edStatus').textContent = msg;
    return null;
  } finally {
    importing = false;
    if (hubTab === 'clips') void refreshClips();
  }
}

$('hubImport').onclick = () => void importVideo();
if (import.meta.env.DEV) Object.assign(window, { __importVideo: importVideo });
$('edAuto').onclick = async () => {
  if (editor.dirty && !confirm('Discard the unsaved changes to this clip?')) return;
  editor.dirty = false;
  const f = await pickVideo();
  if (f) await importVideo(f, 'editor');
};

const editor = new Editor({
  testPlay: async (files) => {
    if (!(await boot())) return;
    try {
      await loadFiles(files);
    } catch (e) {
      $('edStatus').textContent = e instanceof ClipError ? `Can't play yet: ${e.problems.slice(0, 3).join(' ')}` : (e as Error).message;
      return;
    }
    returnTab = 'make';
    startSolo();
    setStatus('Test play. Leave returns to the editor.');
  },
  saved: () => (library.length = 0),
});

function startSolo(): void {
  mode = 'solo';
  showApp();
  booth.configure(soloBoothOptions());
  setSoloView('booth');
}

document.querySelectorAll<HTMLButtonElement>('.hubtab').forEach((b) => (b.onclick = () => setHubTab(b.dataset.tab as HubTab)));
window.addEventListener('beforeunload', (e) => {
  if (editor.dirty) e.preventDefault();
});
setHubTab('play');
if (import.meta.env.DEV) Object.assign(window, { __editor: editor });

// ---------- hub and global keys ----------

const nameInput = $<HTMLInputElement>('playerName');
nameInput.value = localStorage.getItem('overdub.name') ?? '';
nameInput.onchange = () => localStorage.setItem('overdub.name', nameInput.value.trim());

$('solo').onclick = async () => {
  if (!(await boot())) return;
  startSolo();
  if (!app.engine.latencyCalibrated) setStatus('Tip: open "Mic and timing" and run the mic check once so takes land on cue.');
};
$('create').onclick = () => void enterRoom('create');
$('joinForm').onsubmit = (e) => {
  e.preventDefault();
  void enterRoom('join');
};
$('leave').onclick = () => leave();
$('soloLoadClip').onclick = pickClip;
$('soloDemo').onclick = () => void useDemo().then(afterClipChange);
$('playPremiere').onclick = () => void playSoloPremiere();
$('stopPremiere').onclick = stopPlayback;
$('export').onclick = () => void exportMix();
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => (b.onclick = () => setSoloView(b.dataset.view as typeof soloView)));

document.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement;
  if (mode === 'hub') {
    if (typing) return;
    if (hubTab === 'make' && editor.handleKey(e)) return;
    const k = e.key.toLowerCase();
    if ((k === 'q' || k === 'e') && !e.ctrlKey && !e.metaKey)
      setHubTab(HUB_TABS[(HUB_TABS.indexOf(hubTab) + (k === 'q' ? 2 : 1)) % 3]);
    return;
  }
  if (typing || e.repeat) return;
  const k = e.key.toLowerCase();
  const boothShown = !$('booth').hidden;
  if (mode === 'solo' && k === 'q') return setSoloView('booth');
  if (mode === 'solo' && k === 'e') return setSoloView('premiere');
  if (k === ' ') {
    e.preventDefault();
    if (clock && clock.kind !== 'premiere') stopPlayback();
    else if (clock && mode === 'solo') stopPlayback();
    else if (mode === 'solo' && soloView === 'premiere') void playSoloPremiere();
    return;
  }
  if (k >= '1' && k <= '5') {
    const i = Number(k) - 1;
    if (room) room.react(i);
    else if (mode === 'solo' && clock?.kind === 'premiere') {
      showReaction(i);
      $('reactionCount').textContent = `${++reactionCount} reaction${reactionCount === 1 ? '' : 's'} this showing`;
    }
    return;
  }
  if (boothShown) booth.handleKey(k);
});
