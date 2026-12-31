# Architecture

## Process Model

Ambora runs as an Electron app with three processes:

```
┌─────────────────────────────────────────────────┐
│  Main Process (Node.js)                         │
│  ├── Express server (serves phone remote)       │
│  ├── WebSocket server (real-time communication) │
│  ├── Data persistence (JSON files)              │
│  └── IPC bridge to renderer                     │
├─────────────────────────────────────────────────┤
│  Renderer Process (Chromium)                    │
│  ├── React desktop UI                           │
│  ├── Audio engine (Web Audio API + YouTube)     │
│  ├── Zustand stores (single source of truth)    │
│  └── Receives commands via IPC from main        │
├─────────────────────────────────────────────────┤
│  Preload Script                                 │
│  └── Secure IPC bridge (contextBridge)          │
└─────────────────────────────────────────────────┘

Phone Remote (browser on local WiFi)
  ├── Vanilla HTML/CSS/JS (no React, no bundler)
  ├── Served as static files by Express
  └── Communicates via WebSocket
```

## Data Flow

```
Phone Remote ──WebSocket──→ Main Process ──IPC──→ Renderer (audio + state)
                                                        │
                                                        ▼
                                                  Zustand stores
                                                        │
                                                        ▼
                                              Main Process ──WebSocket──→ Phone Remote
                                              (state sync)
```

## Remote Access

`src/main/remoteAccess.ts` decides who may connect to the local server.

- The pairing URL is `http://<ip>:<port>/#<key>`. The key sits after `#` so it is
  never part of a page request; `remote.js` stores it and sends it when opening
  the WebSocket. A wrong key closes the socket with code 4401.
- The key persists in `ambora-data/remote-key`. Renewing it closes every phone.
- `Host` must be an IP address, `localhost` or a `.local` name, and a WebSocket's
  `Origin` must be the page this server sent.

The messages themselves are documented in `docs/REMOTE-PROTOCOL.md`. Ambora has no
MIDI or OSC support of its own: a bridge is a separate program that speaks this
protocol, so its drivers and mappings stay out of the app.

The desktop window loads from a second server bound to exactly `127.0.0.1`, not
from the phone's. Its preload trusts that page, so the address must be one no
other program can answer; never load the window from `localhost`.

`src/main/windowSecurity.ts` keeps the desktop window on its own page and answers
IPC only from it. Register new channels with `handleTrusted` and `onTrusted`.

## Audio Engine

Dual-channel crossfade system with channels A and B that alternate:

1. Climate activated from silence: load on Channel A, fade in
2. Climate switch: load new on inactive channel, crossfade both simultaneously
3. Track ends: crossfade to next track within the climate
4. Supports both local files (Web Audio API) and YouTube (IFrame API)

YouTube iframes share one renderer process, and removing one that has played
freezes the others. A finished YouTube player is therefore paused and parked, and
all parked iframes are removed once no YouTube player is live. After a minute of
silence the paused player is released too, which frees them all; resuming then
reloads the track at its saved position instead of continuing instantly.

## Ambient Engine

`AmbientEngine` runs beside the music engine, sharing its `AudioContext` (owned by
`audio/audioContext.ts`) but never touching the crossfade channels. It plays a
climate's **ambient layers**: wind looping under everything, birds every 8–20
seconds, a raven when the GM taps it.

```
short clip ──decoded once──▶ AudioBuffer cache     long clip ──▶ disk
                                 │                          │
              AudioBufferSourceNode              StreamedClipSource
                                 ├──────────────────────────┘ (one per trigger)
                            layer gain ── layer volume × enabled
                                 │
                            stack gain ── scene fade (one per activation)
                                 │
                           master gain ── master volume
                                 │
                             destination
```

- Clips of up to two minutes (`AMBIENT_DEFAULTS.streamAboveSec`) are decoded once
  and cached, so a one-shot fires with no latency.
- Longer clips stream from disk through `StreamedClipSource`, because decoded audio
  takes about 23 MB a minute. A media element cannot loop without a gap, so a
  streamed loop crossfades its last two seconds into the next pass, played by a
  second element on the same file.
- A "stack" is one climate's live layers. Switching climates fades a new stack in
  while the old one fades out, over the same `crossfadeDuration` as the music.
- Ambient layers are **local files only** — YouTube can't deliver short
  overlapping clips.
- A climate with layers but no tracks plays as an ambience-only scene; the music
  engine tracks this with an `ambient` engine state.
- Runtime layer state (enabled/volume) lives in `audioStore.ambientRuntime` and is
  **ephemeral**: the stored layer holds the scene's authored defaults, and
  re-activating the climate restores them.

See `docs/RFC-ambient-layers.md` for the full design.

## Two Kinds of Operation

Ambora is a performance instrument, and most of what it does happens while a
session is running. But not everything does, and the two kinds of operation are
held to different standards.

**Performance operations** are what the GM does during play: switching
climates, adjusting volume, firing a soundboard pad, toggling an ambient layer.
These must be seamless. Nothing they do may block the UI, and nothing they do
may cut audio that should keep playing.

**Maintenance operations** reorganise a campaign rather than perform it:
importing, collecting media into the campaign folder, and — as they arrive —
moving a campaign to a new directory or packaging it with its media. These are
safe to run at any time, but they are allowed to hold the campaign busy while
they work. A modal that stays open until the operation finishes is acceptable;
background execution, cancellation, and mid-run edits are not requirements, and
adding them means answering where results go, whether a second run can start,
and what happens if the campaign is edited or deleted meanwhile.

The line between the two is not "never during a session". A maintenance
operation is reachable mid-session, so it must not disrupt audio that is already
playing — Collect Media remaps a live ambient layer's paths without re-arming
it, because the collected copy is byte-identical to the file already decoded.
What it need not do is stay interactive, or account for every unlikely
interaction with the session around it.

When a maintenance operation turns out to run long enough in practice that the
modal becomes a problem, that is the evidence to revisit it — not the
hypothetical.

## Auto-update

`src/main/autoUpdate.ts` wraps `electron-updater` against GitHub Releases, which
the release workflow already fills with the `latest*.yml` manifests it reads.

- Runs only in a packaged app that can be replaced in place: macOS, the Windows
  NSIS install, a Linux AppImage. Dev builds and `.deb` installs never check.
- Checks 10 s after startup and every 4 h, downloads in the background, and
  installs on quit. It never restarts on its own: an update is a maintenance
  operation, and it must not end a session the GM is running.
- The renderer sees only `idle`, `downloading` and `ready`. Failed checks are
  logged and retried on the next interval. An error after an update is found
  returns to `idle`, which also covers Squirrel.Mac rejecting a signature after
  electron-updater has already reported the download complete.
- **macOS needs one manifest for both arches.** The two macOS jobs each write a
  `latest-mac.yml`, and the publish job merges them; electron-updater then picks
  the arm64 zip on Apple Silicon and excludes it on Intel.
- **Installs are only possible between builds with the same signing identity.**
  A locally built, ad-hoc-signed app can find and download an update, but
  Squirrel.Mac refuses to install it.

## Preferences

App-wide settings live in `ambora-data/preferences.json`, apart from campaign
data. `src/shared/preferences.ts` holds their shape, defaults, and validation;
the main process reads and writes the file, `preferencesStore` holds them in the
renderer, and `PreferencesDialog` edits them.

The file stores only what the user has chosen. A missing key means "use the
default", so a default can change later without overriding anyone's choice.

## Languages

Catalogs are i18next JSON files in `remote/locales/<language>/`, split so each
side loads only its own strings:

- `desktop.json` is bundled into the renderer, which uses `react-i18next`.
- `remote.json` is fetched by the phone. `remote/i18n.js` provides a small `t()`
  that reads the same format, including `_one` and `_other` plurals.

They sit under `remote/` because that folder is what a packaged build copies to
where the phone's server can reach it.

The phone has no language setting of its own: it follows the `language` in the
desktop's full state and remembers it for the next time it opens.

English is the fallback for a missing key. To add a language, add its two files
and list it in `src/shared/preferences.ts`, `src/renderer/src/lib/i18n.ts` and
`remote/i18n.js`.

## Directory Structure

```
src/main/              → Electron main process
src/preload/           → Preload script for IPC bridge
src/renderer/src/      → Desktop React app
  components/ui/       → shadcn/ui (do not edit)
  components/          → App components
  store/               → Zustand stores
  audio/               → Audio engine
  lib/                 → Types, constants, utilities
remote/                → Phone remote (vanilla JS)
  locales/             → Translation catalogs, desktop and remote
tests/                 → Unit + e2e tests
docs/                  → Architecture docs
```
