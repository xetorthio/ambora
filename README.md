# Ambora

**Atmospheric music manager for tabletop RPG sessions with phone remote control.**

[![CI](https://github.com/xetorthio/ambora/actions/workflows/ci.yml/badge.svg)](https://github.com/xetorthio/ambora/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## Features

- **Campaign-based organization** — Group climates and tracks by campaign for easy session prep
- **One-tap climate switching** — Switch between combat, tavern, forest, and more from your phone
- **Smooth crossfading** — Configurable crossfade between climates for seamless transitions
- **YouTube + local files** — Mix YouTube tracks and local audio files (MP3, WAV, OGG, FLAC)
- **Campaign soundboard** — Trigger one-shot effects from the desktop, keyboard, or phone remote
- **Phone remote control** — Control playback from any phone on your local WiFi via QR code
- **Fully offline** — No internet required for local file playback (YouTube needs connectivity)
- **Cross-platform** — macOS, Windows, and Linux

## Install

Download the installer for your platform from the [latest release](https://github.com/xetorthio/ambora/releases/latest).

### macOS

Download the `.dmg` for your Mac: `arm64` for Apple Silicon, `x64` for Intel.
macOS builds are signed with an Apple Developer ID and notarized, so they open
normally after you drag `Ambora.app` to Applications.

Ambora needs macOS 13 (Ventura) or later. On macOS 12, 0.10.0 is the last version
that runs.

### Windows

Windows SmartScreen may warn that the app is from an unknown publisher. Click
**More info → Run anyway**.

## Updates

From 0.10.0, Ambora checks
[GitHub Releases](https://github.com/xetorthio/ambora/releases) for a new
version when it starts and every few hours. A new version downloads in the
background and installs the next time you quit. Ambora never restarts on its
own, and the sidebar offers **Restart now** if you'd rather not wait. Versions
before 0.10.0 need one last manual install.

This works on macOS, on Windows with the installer, and on Linux with the
AppImage. A `.deb` install updates through your package manager. The check is a
plain request to GitHub and sends no telemetry; offline, it fails silently.

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) 22.12 or later
- npm 10.x or later

### Development

```bash
# Clone the repository
git clone https://github.com/xetorthio/ambora.git
cd ambora

# Install dependencies
npm install

# Start in development mode
npm run dev
```

### Build

```bash
# Production build
npm run build

# Build installer for your platform
npm run dist
```

## Usage

1. **Create a campaign** — Set up a campaign for your adventure
2. **Add climates** — Create moods like "Tavern", "Combat", "Forest" with colors and icons
3. **Add tracks** — Paste YouTube URLs or pick local audio files for each climate
4. **Add sound effects** — Import one-shot sounds and optionally assign letter shortcuts
5. **Start a session** — Scan the QR code in the sidebar from your phone. It carries a key, so the address alone won't connect
6. **Play** — Tap climates and sound effects from your phone

See the [Soundboard Guide](docs/SOUNDBOARD.md) for file import, shortcuts,
playback modes, icons, and remote usage.

To show only some controls on a phone, or to drive Ambora from a MIDI controller,
Stream Deck or script, see [Remote Protocol](docs/REMOTE-PROTOCOL.md).

## Tech Stack

- **Desktop**: Electron + React + TypeScript
- **Styling**: Tailwind CSS v4 + shadcn/ui
- **Audio**: Web Audio API + YouTube IFrame API
- **State**: Zustand
- **Remote**: Express + WebSocket over local WiFi
- **Build**: electron-vite + electron-builder

## Contributing

Contributions are welcome! Please read our [Contributing Guide](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md) before submitting a PR.

## License

[MIT](LICENSE) — Jonathan Leibiusky (@xetorthio)

Bundled FFmpeg binaries are separate subprocesses with their own licenses — see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Acknowledgments

- [shadcn/ui](https://ui.shadcn.com/) for the component library
- [Lucide](https://lucide.dev/) for the icon set
- [electron-vite](https://electron-vite.org/) for the build tooling
- [FFmpeg](https://ffmpeg.org/) for loudness analysis and audio probing
