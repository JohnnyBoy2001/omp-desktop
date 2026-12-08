# OMP Desktop Productivity, Voice Dictation, Phone QR & Usage Limits

[← Back to FAQ Index](./README.md) · Prev: [Desktop Workspace & Right Panel](./desktop-workspace.md) · Next: [Common Gotchas →](./gotchas.md)

Beyond the 3-pane workspace, OMP Desktop adds local voice dictation, a command palette, reusable snippets, phone access over a local relay, multi-profile usage limit tracking, and appearance customization.

---

## 1. Local Offline Speech-to-Text Dictation (`Hold Ctrl+Alt`)

Dictate prompts hands-free with **zero cloud audio uploads**—everything runs locally on your CPU using NVIDIA Parakeet TDT 0.6B (`sherpa-onnx`).

**Step-by-step:**
1. Press and hold **`Ctrl+Alt`** (or click the **mic button** on the left of the composer).
2. On first use, Desktop asks consent to download and validate the local speech model once.
3. Speak naturally—live partial text appears under the composer, and finalized text inserts cleanly with smart spacing and capitalization.
4. Release **`Ctrl+Alt`** (or click **Send** while dictating) to finish and submit.

Configure microphone selection, toggle shortcut, or disable dictation anytime in **Settings → Speech**.

---

## 2. Command Palette, Snippets & Drag-and-Drop

| Feature | How to use it | Why it's handy |
|---|---|---|
| **Command Palette** | Press **`Ctrl+K`** | Jump to any action, modal, or setting without memorizing shortcuts. |
| **Snippets Picker** | Press **`Alt+S`** (or composer button) | Multi-select reusable prompt snippets with a live preview of prepend/append order before sending. |
| **Explorer Drag & Drop** | Drag images or files straight from Windows Explorer into the composer (or into an Agent Hub subagent view) | Images attach as previews; non-image files insert their exact paths at your cursor. |
| **Find in Session** | Press **`Ctrl+F`** | Search the active transcript cleanly (Desktop disables WebView2's native print/reload accelerators so shortcuts stay app-owned). |
| **Clickable `session://` Links** | Ask an agent to find or link past sessions | Clicking a `session://` link in a transcript jumps directly to that live or previous session. |

---

## 3. Local Collab Relay & Open on Phone (QR Code)

OMP Desktop runs its own **local Collab relay** on `ws://127.0.0.1:47862`, so your desktop sessions stay instant and resilient even if `my.omp.sh` has an outage.

### Step-by-Step: Open Any Live Session on Your Phone
1. Click the **Phone QR** button in the session header (or right-click a session → **Open on phone**).
2. Choose **View only** (watch progress safely; link can be copied) or **Control** (prompt, abort, and answer questions from your phone; QR-only and never copied to Windows clipboard history).
3. Scan the QR code with your phone—Desktop bridges the room through `my.omp.sh` with end-to-end client-side encryption.

> **Using terminal-started `omp` sessions?** Add `collab.autoStart: control` and the installed bridge path to `~/.omp/agent/config.yml` so terminal sessions also appear in Desktop with full controls (details: [omp config rollout](../release-and-install.md#omp-config-rollout)).

---

## 4. Usage Limits & Automatic Usage-Limit Handoff

Running multiple subscriptions or OMP profiles?

- **Settings → Usage limits** (and the **New Session** dialog) shows live **5-hour** and **7-day** rate-limit windows across every account in every profile.
- **Usage-limit handoff** (optional extension): configures a per-account 5-hour `soft` (80%) and `hard` (98%) policy so long runs can automatically hand off to a fresh account—or write handoff docs per worktree, wait for the earliest reset, and resume cleanly.

---

## 5. Appearance, Palettes & Semantic Bold Colors

Open **Settings → General → Appearance** to tune readability:
- **7 Color Themes** (each with Dark & Light modes): **Black** (default whole-app theme), **Ocean** (whole-app), **OMP Titanium**, **GitHub Primer**, **Catppuccin**, **Primer High Contrast**, and **Okabe-Ito** (colorblind-safe).
- **Semantic Bold Colors:** Automatically color-codes bold words in agent replies by meaning (errors/failures in red, warnings in amber, pass/fixed in green, numbers, and lead labels) so you can scan long responses in seconds.
- **Text Size, Spacing & Font:** Adjust root text size (12–20 px), compact/comfortable/relaxed spacing, and Inter Variable vs. Segoe UI.
- **Self-Update with Session Restore:** Desktop checks GitHub Releases automatically and supports staged updates that preserve and restore your live sessions and terminals across restarts.

[← Back to FAQ Index](./README.md) · Prev: [Desktop Workspace & Right Panel](./desktop-workspace.md) · Next: [Common Gotchas →](./gotchas.md)
