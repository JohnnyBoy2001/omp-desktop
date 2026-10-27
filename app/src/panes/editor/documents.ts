/**
 * Open editor documents (one Monaco model per file, shared across sessions), with dirty tracking,
 * conflict-checked saves, and reaction to on-disk changes reported by the file watcher.
 */
import { useSyncExternalStore } from "react";
import type { editor } from "monaco-editor";
import { errorCode, errorMessage, fsApi } from "../api";
import type { Encoding, Eol } from "../api";
import { joinPath } from "../paths";
import { subscribeFs } from "../watch";
import { cwdKey } from "../../state";
import { loadMonaco } from "./monaco";

export type DocStatus = "loading" | "text" | "binary" | "tooLarge" | "error";

/** A disk change that needs the user's decision (the buffer has unsaved edits). */
export type DocConflict = "changed" | "deleted" | "saveConflict";

export type DocSnapshot = {
  status: DocStatus;
  dirty: boolean;
  saving: boolean;
  conflict: DocConflict | null;
  /** The file no longer exists on disk (buffer kept; saving recreates it). */
  deleted: boolean;
  error: string | null;
  size: number;
  eol: Eol;
  encoding: Encoding;
};

/** A place to show in the editor: 0-based LSP line/character (UTF-16), optionally a range end. */
export type RevealTarget = { line: number; character: number; endLine?: number; endCharacter?: number };

export class EditorDocument {
  readonly key: string;
  readonly absPath: string;
  model: editor.ITextModel | null = null;
  /** Editor view state (scroll/cursor) remembered while another tab is shown. */
  viewState: editor.ICodeEditorViewState | null = null;
  #version: string | null = null;
  #savedAltVersion = 0;
  #snapshot: DocSnapshot = {
    status: "loading",
    dirty: false,
    saving: false,
    conflict: null,
    deleted: false,
    error: null,
    size: 0,
    eol: "lf",
    encoding: "utf8",
  };
  #listeners = new Set<() => void>();
  #checking = false;
  #recheck = false;
  #reveal: RevealTarget | null = null;
  #revealListeners = new Set<() => void>();

  constructor(
    readonly root: string,
    readonly path: string,
  ) {
    this.absPath = joinPath(root, path);
    this.key = cwdKey(this.absPath);
    void this.#load();
  }

  get snapshot(): DocSnapshot {
    return this.#snapshot;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Asks the editor showing this document (now or once it does) to select and reveal `target`. */
  requestReveal(target: RevealTarget): void {
    this.#reveal = target;
    for (const listener of this.#revealListeners) listener();
  }

  /** The pending reveal request, cleared. */
  takeReveal(): RevealTarget | null {
    const target = this.#reveal;
    this.#reveal = null;
    return target;
  }

  onRevealRequest = (listener: () => void): (() => void) => {
    this.#revealListeners.add(listener);
    return () => {
      this.#revealListeners.delete(listener);
    };
  };

  #set(patch: Partial<DocSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #markClean(): void {
    if (this.model) this.#savedAltVersion = this.model.getAlternativeVersionId();
  }

  async #load(): Promise<void> {
    try {
      const [monaco, content] = await Promise.all([loadMonaco(), fsApi.read(this.root, this.path)]);
      this.#version = content.version;
      if (content.kind !== "text") {
        this.#set({ status: content.kind, size: content.size });
        return;
      }
      const uri = monaco.Uri.file(this.absPath);
      const existing = monaco.editor.getModel(uri);
      existing?.dispose();
      this.model = monaco.editor.createModel(content.text, undefined, uri);
      this.model.setEOL(monaco.editor.EndOfLineSequence.LF);
      this.#markClean();
      this.model.onDidChangeContent(() => {
        const dirty = this.model !== null && this.model.getAlternativeVersionId() !== this.#savedAltVersion;
        if (dirty !== this.#snapshot.dirty) this.#set({ dirty });
      });
      this.#set({ status: "text", size: content.size, eol: content.eol, encoding: content.encoding, error: null });
    } catch (err) {
      this.#set({ status: "error", error: errorMessage(err) });
    }
  }

  /** Saves the buffer. Without `force`, a disk change since load fails as a `saveConflict`. */
  async save(force = false): Promise<boolean> {
    const model = this.model;
    if (!model || this.#snapshot.saving) return false;
    this.#set({ saving: true });
    const altVersion = model.getAlternativeVersionId();
    try {
      const { eol, encoding, deleted } = this.#snapshot;
      const expected = force || deleted ? null : this.#version;
      const result = await fsApi.write(this.root, this.path, model.getValue(), eol, encoding, expected);
      this.#version = result.version;
      this.#savedAltVersion = altVersion;
      this.#set({
        saving: false,
        dirty: model.getAlternativeVersionId() !== altVersion,
        conflict: null,
        deleted: false,
        encoding: result.encoding,
        size: result.size,
        error: null,
      });
      return true;
    } catch (err) {
      if (errorCode(err) === "conflict") this.#set({ saving: false, conflict: "saveConflict" });
      else this.#set({ saving: false, error: errorMessage(err) });
      return false;
    }
  }

  /** Replaces the buffer with the disk content (undoable), discarding unsaved edits. */
  async reload(): Promise<void> {
    try {
      const content = await fsApi.read(this.root, this.path);
      this.#applyDisk(content.kind === "text" ? content : null, content.version);
      if (content.kind !== "text") this.#set({ status: content.kind, size: content.size });
    } catch (err) {
      if (errorCode(err) === "not_found") this.#set({ deleted: true, conflict: null });
      else this.#set({ error: errorMessage(err) });
    }
  }

  #applyDisk(content: { text: string; eol: Eol; encoding: Encoding; size: number } | null, version: string): void {
    this.#version = version;
    if (!content || !this.model) return;
    if (this.model.getValue() !== content.text) {
      this.model.pushEditOperations([], [{ range: this.model.getFullModelRange(), text: content.text }], () => null);
    }
    this.#markClean();
    this.#set({
      dirty: false,
      conflict: null,
      deleted: false,
      eol: content.eol,
      encoding: content.encoding,
      size: content.size,
      error: null,
    });
  }

  /** Keeps the buffer as-is and accepts the disk version as the new save base. */
  keepMine(): void {
    if (this.#snapshot.conflict === "deleted") this.#set({ conflict: null, deleted: true });
    else void this.#acceptDiskVersion();
  }

  async #acceptDiskVersion(): Promise<void> {
    try {
      const content = await fsApi.read(this.root, this.path);
      this.#version = content.version;
      this.#set({ conflict: null });
    } catch {
      this.#set({ conflict: null, deleted: true });
    }
  }

  /** The file changed on disk: reload silently when clean, otherwise ask. */
  async checkDisk(): Promise<void> {
    if (this.#snapshot.status === "loading" || this.#snapshot.saving) return;
    if (this.#checking) {
      this.#recheck = true;
      return;
    }
    this.#checking = true;
    try {
      const content = await fsApi.read(this.root, this.path);
      if (content.version === this.#version) return;
      if (content.kind !== "text" || !this.model) {
        this.#version = content.version;
        if (this.#snapshot.status !== "text") this.#set({ status: content.kind, size: content.size });
        return;
      }
      if (content.text === this.model.getValue()) {
        // Same content (e.g. our own save, a touch): just track the new version.
        this.#version = content.version;
        this.#markClean();
        this.#set({ dirty: false, deleted: false, conflict: null });
      } else if (!this.#snapshot.dirty) {
        this.#applyDisk(content, content.version);
      } else {
        this.#set({ conflict: "changed" });
      }
    } catch (err) {
      if (errorCode(err) === "not_found") {
        if (this.#snapshot.dirty) this.#set({ conflict: "deleted" });
        else this.#set({ deleted: true });
      }
    } finally {
      this.#checking = false;
      if (this.#recheck) {
        this.#recheck = false;
        void this.checkDisk();
      }
    }
  }

  dispose(): void {
    this.model?.dispose();
    this.model = null;
    this.#listeners.clear();
    this.#revealListeners.clear();
  }
}

const documents = new Map<string, EditorDocument>();
let fsHooked = false;

function hookFs(): void {
  if (fsHooked) return;
  fsHooked = true;
  subscribeFs((change) => {
    const changed = new Set(change.paths.map(cwdKey));
    const rootKey = cwdKey(change.root);
    for (const doc of documents.values()) {
      const affected = changed.has(doc.key) || (change.overflow && doc.key.startsWith(`${rootKey}\\`));
      if (affected) void doc.checkDisk();
    }
  });
}

/** The shared document for `root`/`path`, loading it on first use. */
export function openDocument(root: string, path: string): EditorDocument {
  hookFs();
  const key = cwdKey(joinPath(root, path));
  let doc = documents.get(key);
  if (!doc) documents.set(key, (doc = new EditorDocument(root, path)));
  return doc;
}

export function peekDocument(root: string, path: string): EditorDocument | undefined {
  return documents.get(cwdKey(joinPath(root, path)));
}

/** The open document of absolute `path`, if any. */
export function findDocument(path: string): EditorDocument | undefined {
  return documents.get(cwdKey(path));
}

/** The open document whose Monaco model is `model`, if any. */
export function documentForModel(model: editor.ITextModel): EditorDocument | undefined {
  for (const doc of documents.values()) if (doc.model === model) return doc;
  return undefined;
}

export function closeDocument(doc: EditorDocument): void {
  documents.delete(doc.key);
  doc.dispose();
}

const NO_DOC: DocSnapshot = {
  status: "loading",
  dirty: false,
  saving: false,
  conflict: null,
  deleted: false,
  error: null,
  size: 0,
  eol: "lf",
  encoding: "utf8",
};
const noopSubscribe = () => () => undefined;

export function useDocument(doc: EditorDocument | null | undefined): DocSnapshot {
  return useSyncExternalStore(doc ? doc.subscribe : noopSubscribe, () => doc?.snapshot ?? NO_DOC);
}
