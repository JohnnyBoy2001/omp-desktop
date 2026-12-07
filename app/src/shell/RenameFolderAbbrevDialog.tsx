/** Renames a top-level workspace rail folder tile's 1–3 character abbreviation (persisted in settings.json). */
import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  FOLDER_ABBREV_MAX,
  closeModal,
  folderMonogram,
  normalizeFolderAbbreviation,
  setFolderAbbreviation,
  useSettingsStore,
  useUi,
} from "../state";
import type { FolderAbbrevSource } from "../state";
import { Modal } from "./Modal";
import { shortPath } from "./format";

export function RenameFolderAbbrevDialog({ source }: { source: FolderAbbrevSource }) {
  const saved = useSettingsStore((s) => s.settings.folderAbbreviations?.[source.key] ?? "");
  const fallback = folderMonogram(source.name);
  const [draft, setDraft] = useState(saved);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.select();
  }, []);

  const ownsModal = () => {
    const state = useUi.getState();
    return state.modal === "renameFolderAbbrev" && state.folderAbbrevSource?.key === source.key;
  };
  const close = () => {
    if (ownsModal()) closeModal();
  };

  const normalized = normalizeFolderAbbreviation(draft);
  const preview = normalized || fallback;
  const previewWide = Array.from(preview).length >= 3;
  const charCount = Array.from(draft.trim()).length;

  const save = () => {
    setFolderAbbreviation(source.key, normalized);
    close();
  };

  const reset = () => {
    setFolderAbbreviation(source.key, "");
    close();
  };

  return (
    <Modal
      title="Rename folder label"
      onClose={close}
      footer={
        <>
          {saved && (
            <button type="button" className="btn rfa-reset" onClick={reset} title={`Revert to default (${fallback})`}>
              <RotateCcw size={13} />
              Reset
            </button>
          )}
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="submit" form="rename-folder-abbrev-form" className="btn btn-primary">
            Save
          </button>
        </>
      }
    >
      <form
        id="rename-folder-abbrev-form"
        className="ns-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="rfa-meta">
          <span className="rfa-folder-name">{source.name}</span>
          <span className="rfa-folder-path" title={source.cwd}>
            {shortPath(source.cwd)}
          </span>
        </div>
        <div className="rfa-label-row">
          <label className="ns-label" htmlFor="rename-folder-abbrev-input">
            Rail abbreviation (up to {FOLDER_ABBREV_MAX} characters)
          </label>
          <span className="rfa-counter">
            {charCount}/{FOLDER_ABBREV_MAX}
          </span>
        </div>
        <div className="rfa-input-row">
          <span className="lp-rail-tile is-active rfa-preview" aria-hidden title={`Preview: ${preview}`}>
            <span className={`lp-rail-mono${previewWide ? " is-wide" : ""}`}>{preview}</span>
          </span>
          <input
            ref={input}
            id="rename-folder-abbrev-input"
            className="field"
            value={draft}
            placeholder={`Default: ${fallback}`}
            spellCheck={false}
            autoFocus
            onChange={(e) => {
              // Cap by Unicode code points so multi-unit glyphs aren't split mid-surrogate.
              const chars = Array.from(e.target.value);
              setDraft(chars.length > FOLDER_ABBREV_MAX ? chars.slice(0, FOLDER_ABBREV_MAX).join("") : e.target.value);
            }}
          />
        </div>
        <div className="rfa-hint">
          Leave blank to use the automatic label ({fallback}). Saved per folder and restored if you open it again.
        </div>
      </form>
    </Modal>
  );
}
