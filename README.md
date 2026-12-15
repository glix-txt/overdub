# Overdub — prototype (phases 1–3)

An original voice-dubbing party game: solo recording with latency correction, and multiplayer rooms for up to 8 players with a synced premiere and voting. It plays the built-in demo clip or your own video clips.

```powershell
npm install
npm run dev
```

Open http://localhost:5173 in Chrome or Edge, wear **wired headphones**, enter a name, and pick **Solo** or **Create room**. Friends join with the 4-letter invite code.

### Playing across machines on your network

```powershell
npm run dev:lan
```

This serves over HTTPS with a self-signed certificate, because browsers only allow the microphone on localhost or HTTPS. Vite prints a `https://<your-ip>:5173` address. Each player opens it and accepts the certificate warning once. The relay runs inside the dev server, so nothing else needs to run.

## Built-in clips

These ship with the site (`public/clips/`), so every player has something to play without importing anything. They're listed in `src/builtin.ts`. They download from the site the first time someone plays them, and each one's licence credit shows on its card and under the stage.

- **Tears of Steel: The Argument** (25 s, Celia and Thom, 9.9 MB). Tears of Steel © Blender Foundation | mango.blender.org | CC BY 3.0. This is the bridge argument (0:21.5–0:46.5 of the film), cut and separated with the in-browser importer. The lines and speakers were then checked against the film's official English subtitles.

Only add clips you have the rights to share.

## Microphone

The mic is opened only while a take or the mic check is recording, and closed about a second later, so the browser's recording indicator appears only then. The first visit asks for permission once.

## Playing online (GitHub Pages)

Rooms connect browsers directly to each other (WebRTC through [PeerJS](https://peerjs.com)), so the site is static and runs on GitHub Pages with no server of our own.

- The room's first player is the **hub**. It registers the room code with PeerJS's free matchmaking server, and the others connect to it. The hub forwards messages exactly like the old relay did, so the room logic is unchanged.
- If the hub leaves, the next player in join order takes over the code. The others reconnect with their old ids, and the round carries on. This was tested with the host leaving mid-recording: the next player became host with the cast intact, and the third player kept their id.
- Traffic goes directly between browsers, or through PeerJS's public TURN servers when a network blocks direct links. Very strict networks may still fail to connect.
- `.github/workflows/pages.yml` builds and publishes on every push to `main`. The site is served from `/<repo>/` (`BASE_PATH`).

**Self-hosting alternative:** `Dockerfile` builds a single Node server (`server/serve.mjs`) that serves the site and the WebSocket relay (`server/relay.mjs`), with per-IP limits and an origin check. Docker builds set `VITE_TRANSPORT=relay` to use it.

## The hub: Play, Clips, Make

Switch tabs with the buttons or **Q / E**.

- **Play**: Solo, Create room, or Join with a code.
- **Clips**: your library, stored in this browser (IndexedDB). It is the stand-in for the Steam Workshop. Filter by category, language, roles, length, age rating and favourites. Each clip can be played solo, edited, exported as a folder, or deleted. **Import clip folder…** adds a folder after validating it. In a room's lobby, the host can pick a library clip, and the room sends it to everyone.
- **Make**: the clip editor (below).

## Import a video (automatic)

**Import a video** (on Play or Clips) turns any MP4, MOV or WebM with talking into a playable clip. Everything runs in the browser tab, and nothing is uploaded.

1. **Separate voices from music:** HTDemucs ([kreiners/htdemucs-fp16-web-onnx](https://huggingface.co/kreiners/htdemucs-fp16-web-onnx), MIT) via onnxruntime-web and `demucs-web`. It runs on WebGPU and falls back to the float32 model where WebGPU has no `shader-f16`. This gives the backing track and the guide voices.
2. **Find the lines:** detects when someone is speaking in the voice track; long runs are split at pauses.
3. **Write down the text:** Whisper base (`onnx-community/whisper-base`) through transformers.js, one line at a time. It doesn't use Whisper's word timestamps, which are unreliable in the browser.
4. **Who says what:** each sentence (from Whisper's sentence timings) gets a WeSpeaker ResNet34 voice fingerprint (`onnx-community/wespeaker-voxceleb-resnet34-LM`, 26 MB, the model pyannote uses). Fingerprints are grouped by average-linkage clustering at a cosine of 0.28. A short sentence joins the nearest voice, and consecutive sentences by the same voice are joined into lines. Text Whisper typically invents from noise ("you", "Music", lone letters) is dropped.
5. **Portraits:** MediaPipe face detection on frames from each voice's lines. Faces are aligned and identified with SFace (OpenCV Zoo, int8, 10 MB), so shots of one person group together. Each voice gets the face seen most during its own lines and least during the others'.

The first import downloads about 340 MB of models into the browser cache (Cache Storage). Later imports reuse them. With the models cached, a 32 s clip took 27 s on an RTX 3060. Characters are named "Character 1, 2…"; rename them, or fix anything else, with **Fix names or lines**, which opens the editor.

Long or large videos (and MKV/AVI) are first cut to their first 2:30 in the browser with ffmpeg.wasm, without re-encoding. The ffmpeg core (~31 MB) loads only when needed. A 372 MB, 12-minute MOV took 2 s to cut.

**Real-film result (Tears of Steel, first 2:30):** 71 s in total on an RTX 3060. The Thom/Celia argument has all 9 sentences on the right voice, and 7 voices were found over the whole 2:30. WavLM, used before, scattered the argument over 4 voices; on the exact subtitle timings it scored Celia vs Thom as high as Celia vs Celia. Three close-up characters got distinct portraits. Thom and Celia got none, because their scene is a wide shot with faces about 30 px tall; those characters show a coloured initial. Lines still have occasional mishearings ("Very jerk, Tom"). Fix any of this with *Fix names or lines*.

Limits: the video's picture must play in the browser (H.264, VP8/9 or AV1, not HEVC), the file must be under 300 MB, and only the first 2:30 is used.

## Clip editor (Make tab)

1. **Video…**: an MP4 (H.264) or WebM file up to 10 minutes. The clip itself is at most 2:30, so a longer video is trimmed to its first 2:30 until you use **Trim**.
2. **Backing track…**: the music and effects without voices, which is what players hear while they dub. **Guide voices…** is optional and also drives the waveform. **Auto-create from video…** makes both, plus lines, characters and portraits, as described above.
3. **Import subtitles…**: SRT, WebVTT or ASS/SSA. Speakers become characters when the file names them (`NAME: text`, `[Name] text`, WebVTT `<v Name>`, or the ASS Name field). Subtitle times are read against the source video, so trimming first is fine.
4. **Timeline**: drag a block to move it and drag its edges to retime. Double-click a lane to add a line. Click to seek, wheel to scroll, Ctrl+wheel to zoom.
5. **Line panel**: text, character, exact start and end, *Start/End ← playhead* (`[` and `]`), ▶ to play the line with run-in, and the Robot, Echo and Pitch effects. Pitch is stored but not applied yet.
6. **Characters**: up to 8, each with a name and colour. **Grab** takes a portrait from the video: pause on a frame, click Grab, then click a face.
7. **Trim…**: set exact in and out times (or use the playhead) against the source video. It previews which lines will go before you apply. The toast offers **Undo** for 10 seconds, and Ctrl+Z works any time.
8. **Test play** opens the clip in the solo booth, and **Leave** brings you back. **Save to library** (Ctrl+S) validates the clip first. **Export folder** writes the clip folder (Chrome and Edge folder picker).

| Key | Editor |
| --- | --- |
| Space | Play / pause |
| N | New line at the playhead |
| [ / ] | Set the selected line's start / end to the playhead |
| Delete | Delete the selected line |
| ← / → | Nudge the playhead 0.1 s (Shift: 1 s) |
| Ctrl+Z / Ctrl+Y | Undo / redo |

Trimming doesn't re-encode anything. It stores `sourceStartMs` in clip.json, and playback starts the video and audio files from there.

## A round

LOBBY → CASTING → DOWNLOAD → RECORDING (green room) → PREMIERE → VOTE → RESULTS → next clip

| Phase | What happens |
| --- | --- |
| Lobby | The host picks the demo clip or loads a clip folder. |
| Casting | The host gives every role to a player. One player can hold several roles; anyone uncast spectates. |
| Download | Everyone gets the clip from the host and checks its SHA-256 hash. The round waits until all hashes match. |
| Recording | Each performer records only their own lines, then submits. Takes go **only to the host**, so nobody hears anything early. Players who are done wait in the green room (chat). Times out after 5 minutes. |
| Sync | The host sends every take to everyone. Each client syncs its clock with the host (8 pings, lowest round trip wins). |
| Premiere | Everyone starts at an agreed host-clock time, mapped onto each machine's audio clock. Keys 1–5 send reactions. |
| Vote / Results | Best Voice vote (not for yourself), then a scoreboard: votes, Dub Score, reactions, and the titles Best Voice, Sharpest Timing and Crowd Favourite. |

**Host leaves:** every client holds the full room state. The next player in join order becomes host, timestamps move to their clock, and players who had already submitted send their takes again. A departed player is never waited on, and their lines play silent.

## Clip folders

A clip is a folder with `clip.json` at the top, in the format from the design doc:

```json
{
  "formatVersion": 1,
  "id": "my-clip",
  "title": "My Clip",
  "language": "en",
  "ageRating": "everyone",
  "durationMs": 42000,
  "sourceStartMs": 0,
  "category": "Comedy",
  "video": "video.mp4",
  "backing": "backing.ogg",
  "guide": "voices.ogg",
  "characters": [{ "id": "c1", "name": "Captain", "portrait": "c1.webp" }],
  "lines": [
    { "id": "l1", "characterId": "c1", "startMs": 3200, "endMs": 5100, "text": { "en": "We have a problem." },
      "effects": [{ "type": "robot" }] }
  ]
}
```

- `video`: H.264 MP4 or VP8/VP9 WebM, at most 2:30. It plays muted. The audio comes from `backing`.
- `backing`: music and effects **without the voices** (ogg, opus, mp3, wav, m4a, flac). If it is missing, the video's own audio is used and a warning says the original voices will be heard.
- `guide` (optional): the original voices. Players can switch it on in the booth to hear it quietly while recording.
- `portrait` (optional): webp, png or jpg. Without one, the character gets a coloured initial.
- `effects`: `robot` and `echo` are applied at playback. `pitch` is validated but not applied yet.
- `sourceStartMs` (optional): where clip time 0 sits inside the media files. Trim sets it.
- `category` (optional): Comedy, Drama, Action, Animation, Sci-fi, Horror, Kids or Other.


Loaded packs are treated as untrusted. The loader:
- checks the schema and copies only known fields;
- rejects unsafe paths (`..`, absolute paths, odd characters) and file types outside the lists above;
- enforces size limits: video 300 MB, audio 60 MB, image 2 MB, 420 MB in total;
- checks that the video decodes and is long enough;
- ignores any file the manifest doesn't reference, and never runs anything.

## Keys

| Key | Booth | Premiere |
| --- | --- | --- |
| R | Record the current line | |
| ← / → | Previous / next line | |
| P | Play the latest take with the picture | |
| S | Star the latest take (it is used in the premiere) | |
| C | Compare the starred (or previous) take with the latest | |
| Space | Stop | Play / stop (solo) |
| 1–5 | | Reactions |
| Q / E | Switch Booth / Premiere (solo) | |

Run **Mic and timing → Mic check** once per audio setup.

## Files

| File | What |
| --- | --- |
| `server/relay.mjs` | WebSocket relay. It groups sockets by invite code and forwards messages, with no game logic. It stands in for Steam lobbies + Networking Messages. |
| `vite.config.mjs` | Serves the relay at `/relay` on the dev server; `--mode lan` adds HTTPS |
| `src/net/protocol.ts` | `RoomState` and message types |
| `src/net/transport.ts` | Client side of the relay: `send`, `sendBinary`, `peers` |
| `src/room.ts` | Host-authoritative round logic, clip transfer, take collection, clock sync, host migration |
| `src/roomView.ts` | Room screens |
| `src/editor/editor.ts` | Clip editor: draft, undo/redo, characters and portraits, trim, save, test play |
| `src/editor/timeline.ts` | Timeline canvas: waveform, lanes, drag and resize |
| `src/editor/subtitles.ts` | SRT / WebVTT / ASS parsers |
| `src/library.ts` | IndexedDB clip library and folder export |
| `src/clipsView.ts` | Clips tab: filters and cards |
| `src/clipBundle.ts` | Clip folder validation and loading, hashing, video synced to the audio clock |
| `src/booth.ts` | Recording booth (solo and multiplayer) |
| `src/app.ts` | Shared audio transport and clock |
| `src/audio.ts`, `calibration.ts`, `playback.ts`, `scoring.ts`, `takes.ts` | Capture, latency, mixing and effects, Dub Score, take encoding |

## Verified

Tested in the browser pane with simulated loopback mics (output fed back in with a 120 ms delay):
- **Phase 1:** takes land 4 ms from the cue.
- **3-player round:** lobby → casting → download → recording → premiere → vote → results. A player held no one else's audio before recording closed. All three tabs started the premiere within 0.3 ms of each other (same machine, so this checks the scheduling path, not network clock error).
- **Host leaves mid-recording** after submitting: the next player became host and finished the round. Reactions were credited to the performer whose line was playing.
- **Real video clip** (WebM, WAV backing, PNG portrait): the host loaded it, the guest downloaded it with a matching hash, and the premiere played it. In a scheduled premiere, the picture stayed within 17 ms of the audio (5 ms on average).
- **Validator** rejects path traversal, absolute paths, script files, overlong clips, broken lines and more than 8 characters.

- **Auto import:** a 32 s test video had nine TTS lines from three voices over music. The text came back word-perfect. Lines landed about 0.2 s late, which is the test recorder's own offset. Voices: 3 found, with 11 of 11 lines assigned correctly. The backing track kept no voice (the same level during speech as in the gaps), and the voice track had no music (−80 dB in the gaps). The clip played in the booth. Portraits weren't tried on real faces.
- **Editor:** SRT, VTT and ASS parsed with speakers. A 20 s WebM with an audio track was imported, and its waveform decoded. Subtitles created 3 characters and 5 lines. A real mouse drag moved a line, and undo/redo restored it. A portrait was grabbed from a frame. Trim kept 3–15 s, removed the 2 lines it previewed and shifted the rest, and its Undo worked. The clip was saved, filtered in Clips, and played solo with the right video offset. A take on the trimmed clip landed 0.7 ms from the cue. The room lobby offered the clip from the library.

Not yet tried: real microphones, separate machines over the network, a full 8-player room, and the Export folder picker (it needs a real click).

## Still to come

In Turns, Versus and No Preview modes (phase 4); pitch and the other effects, and MP4 export (phase 5); the Steam Workshop with the Steam build; Opus for takes (they travel as 16-bit PCM now); drag-and-drop casting; mini-games; Electron + Steam.
