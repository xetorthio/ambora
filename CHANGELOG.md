# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Harden the packaged app: turn off Electron's debugging switches, run the window in
  a sandbox, and refuse browser permissions Ambora doesn't use
- Stop ffmpeg when a file takes too long to read
- Check the bundled ffmpeg against a known hash, and build releases without write
  access to the repository

### Added

- **Preferences**, opened from the sidebar, with a language setting for the desktop
  and the phone remote: English, Spanish, or Italian. Only part of the text is
  translated so far
- Per-climate play order: shuffle, random, in order, or in order once and then
  shuffle. A climate without its own order keeps following the global shuffle
  button. Campaigns exported from this version can't be imported in earlier ones
- Remote protocol: `stop-climate`, `play`, `pause`, `stop-sound` and
  `set-sound-volume`, for a MIDI or OSC bridge. The protocol is documented in
  `docs/REMOTE-PROTOCOL.md`
- Phone remote: add `?view=` to the address to show only some sections on a device,
  such as `?view=ambient,soundboard` on a second phone
- Phone remote: in landscape the controls sit beside the climates, and a tablet
  gets larger pads and keeps the ambient and soundboard panels open
- Phone remote: **Show names** in the grid settings, to see full climate names
  instead of the three-character codes. Each device remembers its own choice

### Fixed

- Stopping while the next track is still loading now stops, instead of playing
  once it loads
- Phone remote: hide the Ambient or Soundboard button when there is nothing in it

### Changed

- Stream ambient clips longer than two minutes from disk instead of loading them
  whole into memory. An hour of audio used to take about 1.3 GB. A looping one
  blends its last two seconds into the next pass

## [0.11.0] - 2026-12-30

Scan the QR code again on every phone after updating: links and bookmarks from
earlier versions no longer connect.

### Security

- Pair the phone remote with a key carried by the QR code. The key is kept between
  launches, and a button next to the code creates a new one
- Harden the local server, the desktop window, and campaign import
- Serve the desktop window from its own local address, apart from the phone remote.
  The soundboard panel goes back to its default size once
- Update Electron from 39 to 45, `ws`, and the other dependencies with known
  vulnerabilities

### Added

- Climate cards on the desktop: play or stop from the card, switch ambient layers
  for the session, reorder by dragging or with Alt+arrow keys, and duplicate a
  climate
- Phone remote: compact climate pads with an editable three-character code, and a
  choice of 2 to 8 columns or automatic layout
- List the connected phones in the QR panel
- **Show in folder** for local tracks, ambient clips, and soundboard sounds
- Count missing ambient clips in a climate card's missing-audio badge, and check
  files as soon as a campaign opens

### Changed

- Require macOS 13 (Ventura) or later, because Electron dropped macOS 12. A Mac on
  macOS 12 stays on its installed version instead of updating to one that won't open

### Fixed

- Fade music in over the climate's crossfade duration when switching from an
  ambience-only climate; it always took one second, masking the outgoing ambience
- Play the next track when a climate's first one fails to load from silence or
  after an ambience-only climate; it used to start muted
- Release YouTube players after a minute of silence, instead of keeping every
  played video in memory while Ambora is open
- Stop during a crossfade, which was ignored until the crossfade ended

## [0.10.0] - 2026-10-13

### Added

- Update Ambora from GitHub Releases: a new version downloads in the background
  and installs the next time you quit, with **Restart now** in the sidebar if
  you'd rather not wait. Ambora never restarts on its own. Works on macOS, the
  Windows installer, and the Linux AppImage; this version needs one manual install

### Fixed

- List both macOS architectures in the update manifest; each build used to
  overwrite the other's, so only arm64 was listed

### Changed

- Say in the README that macOS builds are signed and notarized

## [0.9.0] - 2026-10-12

### Added

- Collect Media: copy a campaign's local tracks, ambient clips, and soundboard
  sounds into the campaign's own media folder, leaving the originals untouched
- Reorder tracks in a climate by dragging their grip, or with the arrow keys
  when the grip is focused

### Changed

- Remove the 16-climate limit per campaign; once every preset colour and icon
  is in use, new climates cycle through them
- Key the loudness cache by file content instead of path, so moved or collected
  files keep their measurement, and apply cached corrections as soon as a track
  starts
- Recompute the OKLCH values in `docs/DESIGN.md` from the shipped hex colours
- Bump electron-builder to 26.16.1

### Fixed

- Save a climate's resume point under the outgoing climate when switching
  between playing climates, instead of the incoming one
- Resume the right track after a climate's tracks are reordered
- Stop the soundboard accepting internal track drags

## [0.8.1] - 2026-09-14

### Fixed

- Open the desktop window when the preferred port is already in use, walking to
  the next free port instead of leaving the app running with no window
- Report missing local audio files in the soundboard and ambient layers instead
  of failing with a raw HTTP error
- Silence the ambient audition on fade-to-silence and go-idle
- Discard ambient layer triggers superseded by a re-arm
- Synchronise the active climate's runtime state
- Soundboard follow-ups from the missing-file work: surface a phone-initiated
  retry failure on the desktop, stop the ambient copy promising a relink that
  does not exist, and re-read playback diagnostics after the probe completes

### Changed

- Make colour tokens swappable at runtime, so a second palette can override them
- Add `docs/DESIGN.md` documenting the design system and how the tokens are wired

## [0.8.0] - 2026-08-28

### Added

- Campaign-wide soundboard with keyboard shortcuts, configurable retrigger modes,
  circular playback indicators, Lucide icons, bulk audio import, and phone remote controls
- Toggle-based Soundboard Loop mode with synchronized desktop/phone activity,
  a rotating infinite indicator, and a fixed 400ms stop fade
- Random 0–20% pitch/speed variation for Soundboard sounds and Ambient Layers,
  including persisted campaign export/import settings
- Playback progress indicator in the Now Playing bar

## [0.7.3] - 2026-08-07

### Fixed

- Defer ambient random-delay validation until the edit completes
- Harden packaging, the remote protocol, and campaign persistence
- Skip the shared `builder-debug.yml` when uploading release artifacts

## [0.7.2] - 2026-08-05

### Fixed

- Probe imported audio with FFmpeg on Apple Silicon

## [0.7.1] - 2026-08-05

### Fixed

- Resolve local-audio tokens under standard URL parsing

## [0.7.0] - 2026-08-05

### Changed

- Move LUFS analysis to FFmpeg and harden local audio import
- Document ambient layers and signed macOS builds on the website

### Fixed

- Harden local-audio loads, climate probes, and YouTube bootstrap

## [0.6.0] - 2026-08-04

### Fixed

- Stop requesting screen recording, camera, and microphone permissions on macOS

### Changed

- Build macOS for Intel as well, and bound release job runtimes

## [0.5.0] - 2026-08-04

### Added

- Ambient sound layers with random events

### Changed

- Sign and notarize macOS builds, install the Apple Developer ID G2 intermediate,
  and fail the build when signing or notarization is missing

### Fixed

- Resolve duration for VBR MP3s with no Xing header
- Allow `fetch()` of the local-audio protocol
- Don't ad-hoc re-sign a properly signed macOS app

## [0.4.0] - 2026-07-31

### Added

- Surface unplayable tracks in the UI

### Fixed

- Resilient local-file playback (#9)

## [0.3.0] - 2026-07-23

### Added

- Per-track play button in climate detail (#7)

### Fixed

- Disable YouTube AGC on Linux to stop screen-capture prompts (#6)

## [0.2.2] - 2026-07-20

### Added

- Crossfade between tracks within a climate; quiet rapid-skip

### Fixed

- Produce a valid ad-hoc macOS signature for unsigned builds

## [0.2.1] - 2026-07-16

### Changed

- Reduce redundant disk I/O for local track normalization
- Bump electron-builder to 26.15.3

### Fixed

- Honor HTTP Range requests in the local-audio protocol handler

## [0.2.0] - 2026-03-02

### Added

- Campaign export/import (`.ambora` files)
- Show the app version in the window title

## [0.1.1] - [0.1.8] - 2026-03-02

### Fixed

- macOS packaging: ad-hoc signing, entitlements, and hardened runtime to resolve
  DMG launch crashes
- Release workflow: draft-release creation, artifact upload, and generated notes

## [0.1.0] - 2026-03-02

### Added

- Initial project scaffolding with electron-vite + React + TypeScript
- Tailwind CSS v4 dark theme with design system
- shadcn/ui component library
- ESLint, Prettier, Husky + lint-staged tooling
- CI/CD workflows for GitHub Actions
- Data layer with JSON persistence, IPC bridge, and Zustand stores
- Desktop UI shell with sidebar, campaign management, climate grid, and now-playing bar
- Audio engine with dual-channel crossfade and local file playback
- Express + WebSocket server and phone remote UI with climate grid and playback controls
- YouTube playback integration
- Automatic audio normalization and dynamic compression
- Shuffle mode, per-climate playback position resume, and mute toggle
- QR code connection panel for phone remote
- Starter campaign with 15 RPG climates and verified YouTube tracks
- Ambora logo, brand assets, and landing page
