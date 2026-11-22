/**
 * Monaco bootstrap: the locally installed `monaco-editor` (never a CDN) with Vite-bundled workers.
 * Loaded lazily (dynamic import) the first time a Files/Changes view needs an editor.
 */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

// Files are opened one at a time without their project, so semantic checks would flag every import. The worker only
// sees open files: definitions come from the language servers (lsp-monaco.ts); its references and rename are off.
for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
  defaults.setModeConfiguration({ ...defaults.modeConfiguration, definitions: false, references: false, rename: false });
}

/** A `#hex`, `rgb()` or `rgba()` CSS color as a Monaco theme color (`#rrggbb[aa]`); null for others and transparent. */
function cssColorToHex(color: string): string | null {
  const value = color.trim();
  if (/^#[0-9a-f]{3,8}$/i.test(value)) return value;
  const m = value.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (alpha === 0) return null;
  const channels = [Number(m[1]), Number(m[2]), Number(m[3]), ...(alpha < 1 ? [alpha * 255] : [])];
  return `#${channels.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Monaco menu colors (editor context menu) from the app tokens its own context menus use (`.ctx-menu`, shell.css).
 * Menus highlight the hovered/focused item with the list hover colors.
 */
const MENU_TOKENS: Record<string, string> = {
  "menu.background": "--surface-raised",
  "menu.foreground": "--text",
  "menu.border": "--border-strong",
  "menu.separatorBackground": "--border",
  "list.hoverBackground": "--accent-soft",
  "list.hoverForeground": "--text",
};

function isDark(): boolean {
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark" || theme === "light") return theme === "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Defines and applies the app-matching theme (background taken from the panel surface, menus from the app tokens). */
export function applyTheme(): void {
  const probe = document.querySelector(".rp-root") ?? document.body;
  const background = cssColorToHex(getComputedStyle(probe).backgroundColor);
  const dark = isDark();
  const colors: Record<string, string> = {};
  if (background) {
    colors["editor.background"] = background;
    colors["editorGutter.background"] = background;
  }
  const tokens = getComputedStyle(document.documentElement);
  for (const [key, token] of Object.entries(MENU_TOKENS)) {
    const color = cssColorToHex(tokens.getPropertyValue(token));
    if (color) colors[key] = color;
  }
  monaco.editor.defineTheme("omp", { base: dark ? "vs-dark" : "vs", inherit: true, rules: [], colors });
  monaco.editor.setTheme("omp");
}

let themeWatch = false;
function watchTheme(): void {
  if (themeWatch) return;
  themeWatch = true;
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  new MutationObserver(applyTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-chat-palette", "class"],
  });
}

applyTheme();
watchTheme();

export { monaco };
