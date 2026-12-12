# Koala Clash
<p align="center">
  <img src="./build/icon.png" alt="Clash" width="128" />
  <br>
  <br>
  <a href="https://github.com/coolcoala/koala-clash/releases">
    <img src="https://img.shields.io/github/release/coolcoala/koala-clash/all.svg">
  </a>
</p>
<h3 align="center">GUI client for <a href="https://github.com/MetaCubeX/mihomo">Mihomo</a></h3>

## Features

- [x] Out-of-the-box Tun mode without service mode
- [x] Multiple color themes
- [x] Support for most Mihomo configuration options
- [x] Built-in Mihomo cores (stable and alpha)

## Screenshots
![Preview](./docs/preview.png)

## Development

### Requirements

- **Node.js** 24 LTS
- **pnpm** 10.33.0 (pinned in package.json)
- **Git**

### Tech Stack

Koala Clash is built with Electron + React + TypeScript.

**Frontend:** React 19, shadcn/UI, Tailwind CSS, Monaco Editor

**Backend:** Electron, Mihomo Core, sysproxy-go

### Quick Start

```bash
git clone https://github.com/coolcoala/koala-clash.git
cd koala-clash
pnpm install
pnpm dev
```

If Electron fails to install:

```bash
cd node_modules/electron && node install.js && cd ../..
```

### Project Structure

```
src/
├── main/               # Electron main process
│   ├── core/           # Mihomo core management
│   ├── config/         # Configuration management
│   ├── resolve/        # Tray, shortcuts, auto-updater
│   ├── sys/            # System integration (sysproxy, autorun)
│   └── utils/          # Utilities
├── renderer/           # React frontend
│   └── src/
│       ├── components/ # React components
│       ├── pages/      # Page components
│       ├── hooks/      # Hooks and context providers
│       └── utils/      # Frontend utilities
├── preload/            # Preload scripts (IPC bridge)
└── shared/types/       # Shared TypeScript types
```

### Commands

| Command | Description |
|---------|-------------|
| `pnpm dev` | Start dev server (renderer hot reloads, main requires restart) |
| `pnpm lint` | Run ESLint |
| `pnpm format` | Run Prettier |
| `pnpm typecheck` | TypeScript type checking |
| `pnpm build:win` | Build for Windows |
| `pnpm build:mac` | Build for macOS |
| `pnpm build:linux` | Build for Linux |

Architecture and format can be specified via flags:

```bash
pnpm build:win nsis --x64
pnpm build:mac pkg --arm64
pnpm build:linux deb --x64
```

### Quality checks

To work on the renderer and tests without installing the proxy core, run
`pnpm install --frozen-lockfile --ignore-scripts` and `pnpm exec install-electron`.
Use a regular installation for the full application.

| Command | Purpose |
|---|---|
| `pnpm test` | Run the Vitest regression suite |
| `pnpm lint:check` | Check source, scripts and tests without rewriting files |
| `pnpm check:cycles` | Report circular imports with dependency-cruiser |
| `pnpm check:unused` | Check unused files and dependencies with Knip |
| `pnpm build:app && pnpm test:electron` | Exercise the built preload and renderer in Electron using Playwright and a test main process |
| `pnpm profile:renderer` | Build with React Profiler and record a Perfetto trace in `out/test-results/renderer.pftrace` |

The Electron test uses temporary user data and fixture IPC responses. It exercises log updates and
connection controls without launching Mihomo or modifying system settings. On headless Linux,
use `xvfb-run -a pnpm test:electron` after the build. Rebuild with `pnpm build:app` after profiling
to restore the normal renderer.

### Build Artifacts

- **Windows**: `.exe` (NSIS installer), `.7z` (portable)
- **macOS**: `.pkg`
- **Linux**: `.deb`, `.rpm`, `.pkg.tar.xz` (pacman)

### NixOS

Koala Clash isn't packaged in nixpkgs, but there's a community-maintained flake: [koala-clash-nix](https://github.com/endotrizine/koala-clash-nix). It provides a package and a NixOS module with TUN mode support out of the box (no root required).

## Credits

Based on [Sparkle](https://github.com/xishang0128/sparkle) by [xishang0128](https://github.com/xishang0128).
