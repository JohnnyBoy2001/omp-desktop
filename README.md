# OMP Desktop

OMP Desktop is a Windows desktop app for [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`) sessions. It lists
the `omp` sessions running on your machine, lets you view and steer them, start or resume sessions, and work with
their files, changes, terminals and browser in one window. It consists of a background **host**, a Tauri **GUI** and an
`omp` **bridge** extension.

Visual FAQ & user guide (OMP CLI + OMP Desktop): [docs/faq/README.md](docs/faq/README.md). Technical documentation index: [docs/README.md](docs/README.md). Contributors and coding agents: read [AGENTS.md](AGENTS.md).

## Download & Install (Windows x64)

1. Download the latest `OMP.Desktop_*_x64-setup.exe` from [GitHub Releases](https://github.com/JohnnyBoy2001/omp-desktop/releases/latest).
2. Run the per-user installer. The installer is currently unsigned, so Windows SmartScreen may show *"Windows protected your PC"* — click **More info → Run anyway**.
3. Launch **OMP Desktop**:
   - If `omp` CLI is not installed yet, the first-run setup popup detects your system and downloads + SHA-256-verifies `omp.exe` automatically.
   - New installs include a 27-step interactive walkthrough (replay anytime from **Settings → Appearance**).
   - Future updates are checked automatically from GitHub Releases and applied after your confirmation (from the sidebar **Updates** button or **Settings → Updates**).
4. **Sign in to a model provider** (first time using `omp`):
   - Start a session, switch to the **Raw OMP** tab in the right panel, and run `/login`.
   - Pick your provider (GitHub Copilot, OpenAI, Anthropic, OpenRouter, Gemini API key, etc.) and sign in with your credentials.
   - `/login` is an interactive terminal flow, so it runs in **Raw OMP** rather than the Desktop composer (see [OMP CLI Slash Commands Not Supported in Desktop](#omp-cli-slash-commands-not-supported-in-desktop)).

   ![Running /login in the Raw OMP tab](docs/images/raw-omp-login.png)

   ![Selecting a model provider in Raw OMP after running /login](docs/images/raw-omp-login-providers.png)

## Supported platform

Windows 10 version 1809 (build 17763) or later, x64, with the Microsoft Edge WebView2 Runtime (Evergreen). ARM64 is
unverified. Other operating systems are not supported.

## Supported OMP CLI

<!-- omp-cli-compat:start -->
- **Verified `omp` CLI version:** `19.5.1` (upstream [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi/releases/tag/v19.5.1))
- **Last verified:** `2026-12-11T18:29:30Z` on Desktop commit `9208863`
- **Source of truth:** [`omp-cli-compat.json`](omp-cli-compat.json) — verified with `pwsh -NoProfile -File scripts\check-cli-parity.ps1`
<!-- omp-cli-compat:end -->

## OMP CLI Slash Commands Not Supported in Desktop

Most `omp` slash commands work natively in OMP Desktop (via Desktop modals/panels, bridge RPCs, or session turns). The terminal-only commands below are **not supported natively in OMP Desktop** — typing them in the composer or Command Palette shows a notice with an **Open Raw OMP** button so you can run them directly in the Raw OMP tab (or your external terminal) without locking up the session:

| Category | Commands (use Raw OMP) | Why |
|---|---|---|
| **TUI Dashboards & Wizards** | `/settings`, `/setup` (`/providers`), `/extensions` (`/status`), `/agents`, `/debug` | Interactive TUI config trees and dashboards. |
| **Auth, Secrets & `$EDITOR`** | `/login`, `/logout`, `/secrets`, `/local` | Interactive OAuth prompts, hidden terminal secret input, and external `$EDITOR`. |
| **Multi-Subcommand Management CLIs** | `/mcp`, `/ssh`, `/marketplace`, `/plugins` (`/plugin`), `/skills`, `/memory`, `/security` | Large CLI management surfaces better suited to the terminal. |
| **Terminal Media & Blocking Overlays** | `/live`, `/record`, `/pause`, `/changelog` | Realtime voice mode (Desktop has built-in STT), PTY screen recording, blocking freeze overlay, and CLI release notes. |
| **TUI Selectors & Destructive Prompts** | `/branch` (`/rewind`), `/tree`, `/btw`, `/delete` | Interactive TUI branch/message selectors, side-question overlay, and terminal delete confirmation. |
| **Subcommand-Only Exceptions** | `/todo edit`, `/git <revision>`, `/session delete`, `/fork pane\|window\|tab`, `/goal show`, `/schedule list`, `/sampling` (no args), `/modelpreset list`, `/advisor configure\|status` | Open `$EDITOR`, require a terminal multiplexer, or print TUI-only status/lists (other forms of these commands work in Desktop). |

## Prerequisites

To build and develop (details: [docs/development.md](docs/development.md#prerequisites)):

| Tool | Minimum |
|---|---|
| Node.js (with npm) | 24 (`.nvmrc`) |
| Rust (rustup, stable MSVC toolchain) | 1.90 |
| Visual Studio 2022 C++ Build Tools + Windows SDK | MSVC linker and resource compiler |
| PowerShell (`pwsh`) | 7.2 |
| Git for Windows | — |
| WebView2 Runtime (Evergreen) | — |
| `omp` | Needed to run sessions. Run `omp --version`; see [Supported OMP CLI](#supported-omp-cli) and [`omp-cli-compat.json`](omp-cli-compat.json) for the verified version. |

Optional: `gh` / `az` for the PR status tab; Chrome with the OMP browser-relay extension for the browser relay mode.

## Quick start (development)

```powershell
git clone https://github.com/JohnnyBoy2001/omp-desktop.git
cd omp-desktop\app
npm ci
cd ..
cargo build -p omp-desktop-host
cd app
npm run tauri dev
```

Without extra environment variables a dev GUI attaches to (or starts) the **real** host and hands off to an installed
OMP Desktop if one is running. If you already use OMP Desktop or have live `omp` sessions, run against an isolated test
host instead: see [docs/development.md](docs/development.md#running-dev).

## Build an installer from source

`pwsh -NoProfile -File scripts\build-release.ps1` builds a per-user NSIS installer
(`target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe`). Install, upgrade and uninstall details:
[docs/release-and-install.md](docs/release-and-install.md).

## omp configuration for terminal sessions

Sessions started from OMP Desktop work without config changes. For `omp` sessions you start in your own terminals to
show up and be controllable, each omp config (`~/.omp/agent/config.yml` and every
`~/.omp/profiles/<name>/agent/config.yml`) needs:

- `collab.autoStart: control`: omp lists only sessions with Collab auto-start in the registry OMP Desktop reads
  ([docs/architecture.md](docs/architecture.md#session-discovery));
- the installed bridge `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts` (as an absolute path) in
  `extensions:`, which gives the app its controls.

Optional: `collab.relayUrl: ws://127.0.0.1:47862` hosts the session on OMP Desktop's local Collab relay, so
`my.omp.sh` outages no longer interrupt the app; phones still join through `my.omp.sh`
([docs/host.md](docs/host.md#local-collab-relay)).

Step by step: [docs/release-and-install.md](docs/release-and-install.md#omp-config-rollout).

## License

MIT, see [LICENSE](LICENSE). Code ported from oh-my-pi keeps its own license files
(`packages/collab-client/LICENSE-oh-my-pi`, `app/src/collab-ui/LICENSE-oh-my-pi`).
