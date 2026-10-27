/** Cross-tab actions on the Files tab state. */
import { cwdKey } from "../../state";
import { openDocument } from "../editor/documents";
import type { RevealTarget } from "../editor/documents";
import { joinPath } from "../paths";
import { editorKey, updatePanel } from "../store";
import type { EditorTabRef } from "../store";

/**
 * Opens `root`/`path` as an editor tab (reusing a tab for the same file) and shows the Files tab. With `target`
 * (0-based LSP position, optionally a range end) the editor selects and reveals it, now or once the file loads.
 */
export function openFileInFiles(sessionKey: string, root: string, path: string, target?: RevealTarget): void {
  updatePanel(sessionKey, (s) => {
    const abs = cwdKey(joinPath(root, path));
    const existing = s.files.tabs.find((t) => cwdKey(joinPath(t.root, t.path)) === abs);
    const ref: EditorTabRef = existing ?? { root, path };
    const tabs = existing ? s.files.tabs : [...s.files.tabs, ref];
    return { ...s, tab: "files", files: { ...s.files, tabs, active: editorKey(ref) } };
  });
  if (target) openDocument(root, path).requestReveal(target);
}
