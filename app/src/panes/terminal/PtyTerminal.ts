/**
 * One xterm.js terminal bound to a host PTY. The terminal (and its DOM element) outlives React
 * mounts: switching tabs/sessions moves the element instead of replaying scrollback.
 */
import { Terminal } from "@xterm/xterm";
import type { ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { host } from "../../host";
import { clipboardAction, encodeWin32Key, needsWin32Record } from "./keys";

export type PtyKind = "shell" | "omp";

const DARK_ANSI: ITheme = {
  black: "#1e1e1e", red: "#f14c4c", green: "#23d18b", yellow: "#f5f543", blue: "#3b8eea",
  magenta: "#d670d6", cyan: "#29b8db", white: "#cccccc", brightBlack: "#666666", brightRed: "#f14c4c",
  brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6",
  brightCyan: "#29b8db", brightWhite: "#e5e5e5",
};
const LIGHT_ANSI: ITheme = {
  black: "#000000", red: "#cd3131", green: "#00bc00", yellow: "#949800", blue: "#0451a5",
  magenta: "#bc05bc", cyan: "#0598bc", white: "#555555", brightBlack: "#666666", brightRed: "#cd3131",
  brightGreen: "#14ce14", brightYellow: "#b5ba00", brightBlue: "#0451a5", brightMagenta: "#bc05bc",
  brightCyan: "#0598bc", brightWhite: "#a5a5a5",
};

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function terminalTheme(): ITheme {
  const dark = document.documentElement.dataset.theme !== "light";
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    background: cssVar("--bg", dark ? "#1e1e1e" : "#ffffff"),
    foreground: cssVar("--text", dark ? "#cccccc" : "#1f1f1f"),
    cursor: cssVar("--text", dark ? "#cccccc" : "#1f1f1f"),
    selectionBackground: dark ? "#264f78" : "#add6ff",
  };
}

const live = new Set<PtyTerminal>();
let themeObserver: MutationObserver | null = null;
function watchTheme(): void {
  if (themeObserver) return;
  themeObserver = new MutationObserver(() => {
    const theme = terminalTheme();
    for (const t of live) t.term.options.theme = theme;
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

export class PtyTerminal {
  readonly element = document.createElement("div");
  readonly term: Terminal;
  #fit = new FitAddon();
  #opened = false;
  #attach: Promise<void> | null = null;
  #unsubscribePty: (() => void) | null = null;
  #resizeObserver: ResizeObserver | null = null;
  #frame = 0;
  #resizeTimer: number | undefined;
  #sentSize = { cols: 0, rows: 0 };
  /** conhost requests win32-input-mode at startup; on unless the PTY turns it off (`CSI ?9001l`). */
  #win32Input = true;
  /** `code`s whose keydown was sent as a key record (their keyup must be too). */
  #pressed = new Set<string>();
  #exited = false;
  #disposed = false;

  constructor(
    readonly ptyId: number,
    readonly kind: PtyKind,
  ) {
    this.element.className = "rp-xterm";
    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: cssVar("--font-mono", "Cascadia Mono, Consolas, monospace"),
      fontSize: 13,
      scrollback: 10_000,
      theme: terminalTheme(),
      windowsPty: { backend: "conpty" },
    });
    this.term.loadAddon(this.#fit);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";

    const setWin32Mode = (enable: boolean) => (params: (number | number[])[]) => {
      if (params.includes(9001)) this.#win32Input = enable;
      return false; // let xterm.js process the rest of the sequence normally
    };
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, setWin32Mode(true));
    this.term.parser.registerCsiHandler({ prefix: "?", final: "l" }, setWin32Mode(false));

    this.term.attachCustomKeyEventHandler((ev) => this.#onKey(ev));
    this.term.onData((data) => this.#send(data));
    this.term.onBinary((data) => this.#send(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    this.term.onResize(({ cols, rows }) => this.#queueResize(cols, rows));
    live.add(this);
    watchTheme();
  }

  get exited(): boolean {
    return this.#exited;
  }

  /** Places the terminal in `container`, opening and attaching it on first use. */
  mount(container: HTMLElement): void {
    if (this.#disposed) return;
    container.appendChild(this.element);
    if (!this.#opened) {
      this.#opened = true;
      this.term.open(this.element);
      this.#loadWebgl();
    }
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = new ResizeObserver(() => this.#scheduleFit());
    this.#resizeObserver.observe(container);
    this.#fitNow();
    this.term.refresh(0, this.term.rows - 1);
    this.#attach ??= this.#attachPty();
  }

  /** Takes the element out of the DOM; output keeps flowing into the buffer. */
  unmount(): void {
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    cancelAnimationFrame(this.#frame);
    this.element.remove();
  }

  focus(): void {
    this.term.focus();
  }

  markExited(code: number | null): void {
    if (this.#exited) return;
    this.#exited = true;
    this.term.write(`\r\n\x1b[2m[process exited${code === null ? "" : ` with code ${code}`}]\x1b[0m\r\n`);
  }

  /** Detaches from the PTY (the process keeps running in the host) and frees the terminal. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.unmount();
    clearTimeout(this.#resizeTimer);
    this.#unsubscribePty?.();
    if (!this.#exited) host.call("pty.detach", { ptyId: this.ptyId }).catch(() => undefined);
    live.delete(this);
    this.term.dispose();
  }

  async #attachPty(): Promise<void> {
    this.term.reset();
    this.#unsubscribePty = host.onPty(this.ptyId, (bytes) => this.term.write(bytes), {
      onReattach: () => {
        // Host reconnect: it replays scrollback again, so start from a clean screen.
        this.term.reset();
        if (this.kind === "omp") void this.#nudge();
      },
    });
    const { cols, rows } = this.term;
    this.#sentSize = { cols, rows };
    try {
      // The host queues the scrollback snapshot before this response, then streams live output.
      await host.call("pty.attach", { ptyId: this.ptyId, cols, rows });
    } catch (err) {
      this.term.write(`\r\n\x1b[31m[could not attach: ${err instanceof Error ? err.message : String(err)}]\x1b[0m\r\n`);
      this.#attach = null;
      return;
    }
    // Raw ring replay is only a faithful screen while it holds the last full repaint; a resize
    // round-trip makes omp/conhost repaint the whole screen (PtyHeadless §5.3).
    if (this.kind === "omp") await this.#nudge();
  }

  async #nudge(): Promise<void> {
    const { cols, rows } = this.term;
    try {
      await host.call("pty.resize", { ptyId: this.ptyId, cols: Math.max(2, cols - 1), rows });
      await host.call("pty.resize", { ptyId: this.ptyId, cols, rows });
    } catch {
      // Disconnected: the reconnect path nudges again.
    }
  }

  #send(data: string | Uint8Array): void {
    if (this.#exited) return;
    host.ptyInput(this.ptyId, data);
  }

  #onKey(ev: KeyboardEvent): boolean {
    if (ev.type === "keydown") {
      const clip = clipboardAction(ev, this.term.hasSelection());
      if (clip === "copy") {
        // Let the native copy event run; xterm.js fills the clipboard from its selection.
        setTimeout(() => this.term.clearSelection(), 0);
        return false;
      }
      if (clip === "paste") return false; // native paste event → xterm.js bracketed paste
    }
    if (!this.#win32Input) return true;
    if (ev.type === "keydown" && needsWin32Record(ev)) {
      ev.preventDefault();
      this.#pressed.add(ev.code);
      this.#send(encodeWin32Key(ev, true));
      return false;
    }
    if (ev.type === "keyup" && this.#pressed.delete(ev.code)) {
      ev.preventDefault();
      this.#send(encodeWin32Key(ev, false));
      return false;
    }
    // Suppress the keypress that follows a key we already encoded.
    if (ev.type === "keypress" && this.#pressed.has(ev.code)) return false;
    return true;
  }

  #loadWebgl(): void {
    try {
      const webgl = new WebglAddon();
      // Context loss (GPU reset, too many contexts): fall back to the DOM renderer.
      webgl.onContextLoss(() => webgl.dispose());
      this.term.loadAddon(webgl);
    } catch {
      // WebGL unavailable: xterm.js keeps its DOM renderer.
    }
  }

  #scheduleFit(): void {
    cancelAnimationFrame(this.#frame);
    this.#frame = requestAnimationFrame(() => this.#fitNow());
  }

  #fitNow(): void {
    if (!this.element.isConnected || this.element.clientWidth === 0 || this.element.clientHeight === 0) return;
    const dims = this.#fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    if (dims.cols !== this.term.cols || dims.rows !== this.term.rows) this.#fit.fit();
  }

  #queueResize(cols: number, rows: number): void {
    clearTimeout(this.#resizeTimer);
    this.#resizeTimer = setTimeout(() => {
      if (this.#exited || (cols === this.#sentSize.cols && rows === this.#sentSize.rows)) return;
      this.#sentSize = { cols, rows };
      host.call("pty.resize", { ptyId: this.ptyId, cols, rows }).catch(() => undefined);
    }, 60);
  }
}
