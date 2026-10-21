/**
 * New worktree in a placement folder (picked in the folder menu): a type (the name's prefix, see `worktreeKinds`), name,
 * plus extra products when the placement's rule is sparse ⇒ `git_worktree_create` (fetches the latest main from the
 * repository's remote and branches
 * `<branchPrefix><name>` from it; without a remote or when the fetch fails it starts from the local default branch and
 * returns a warning) ⇒
 * omp session (`default`) in the new worktree.
 */
import { Check, FolderGit2, LoaderCircle, Lock, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { errorMessage, gitApi } from "../panes/api";
import type { WorktreeProducts } from "../panes/api";
import { closeModal, describeError, launchSession, notify } from "../state";
import type { WorktreeSource } from "../state";
import { Modal } from "./Modal";
import { WORKTREE_KINDS, withWorktreeKind, worktreeKindOf } from "./worktreeKinds";
import type { WorktreeKind } from "./worktreeKinds";

export function NewWorktreeDialog({ source }: { source: WorktreeSource }) {
  const { cwd, placement } = source;
  const sparse = placement.rule?.sparse ?? null;
  const [nameInput, setNameInput] = useState("");
  const [extras, setExtras] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(placement.ruleError);
  // Closing the dialog doesn't stop git: a creation that outlives it still starts the session, or reports by notice.
  // Set in the effect body too: StrictMode's dev re-mount runs the cleanup once before the dialog is really shown.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // `Modal` focuses its first control, a Type chip: start on the name instead. The fields are disabled while git runs,
  // which drops focus to the page: after a failure put it back on the name, so it can be fixed and Esc reaches the
  // dialog again.
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!creating) nameRef.current?.focus();
  }, [creating]);

  const kind = worktreeKindOf(nameInput);
  // A chip swaps the name's recognized prefix for its own (the selected chip removes it), then hands the caret back to
  // the end of the name. Rendered before focusing, so the caret lands after the new value.
  const pickKind = (picked: WorktreeKind) => {
    const next = withWorktreeKind(nameInput, picked.id === kind?.id ? null : picked);
    flushSync(() => setNameInput(next));
    nameRef.current?.focus();
    nameRef.current?.setSelectionRange(next.length, next.length);
  };

  const name = nameInput.trim();
  // The folder `git_worktree_create` derives from the name: `/` and characters Windows forbids in names become `-`.
  const folder = name.replace(/[\u0000-\u001f\u007f-\u009f/\\:<>"|?*]/g, "-");
  const sep = placement.path.includes("\\") ? "\\" : "/";
  const parent = `${placement.path.replace(/[\\/]+$/, "")}${sep}`;
  const blocked = placement.ruleError !== null;

  const create = async () => {
    if (!name || creating || blocked) return;
    setCreating(true);
    setError(null);
    let path: string;
    let warning: string | null;
    try {
      ({ path, warning } = await gitApi.createWorktree({ cwd, placement: placement.path, name, extraProducts: extras }));
    } catch (err) {
      // Invalid name, branch or folder exists, no commit to start from, unknown product, …: stay open so it can be fixed.
      if (mounted.current) {
        setError(errorMessage(err));
        setCreating(false);
      } else {
        notify("error", "New worktree failed", errorMessage(err));
      }
      return;
    }
    if (mounted.current) closeModal();
    if (warning) notify("info", "Worktree started from a local branch", warning);
    try {
      await launchSession({ cwd: path, profile: "default" });
    } catch (err) {
      notify("error", "Worktree created, but its session did not start", `${path}: ${describeError(err)}`);
    }
  };

  return (
    <Modal
      title="New worktree"
      onClose={closeModal}
      width={sparse ? 580 : 520}
      footer={
        <>
          <button type="button" className="btn" onClick={closeModal}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={creating || !name || blocked} onClick={() => void create()}>
            {creating && <LoaderCircle size={14} className="spin" />}
            Create and start session
          </button>
        </>
      }
    >
      <form
        className="ns-form"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <div className="wt-head" title={placement.path}>
          <div className="wt-head-label">
            <FolderGit2 size={14} />
            <span>{placement.label}</span>
            {sparse && <span className="badge">sparse</span>}
          </div>
          <div className="wt-head-path faint">{placement.path}</div>
        </div>
        <div className="ns-label" id="wt-type-label">
          Type
        </div>
        <div className="wt-kinds" role="radiogroup" aria-labelledby="wt-type-label">
          {WORKTREE_KINDS.map((k) => {
            const Icon = k.icon;
            const selected = k.id === kind?.id;
            return (
              <button
                key={k.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`wt-kind${selected ? " is-selected" : ""}`}
                title={[k.prefix, ...k.aliases].join(" ")}
                disabled={creating}
                onClick={() => pickKind(k)}
              >
                <Icon size={14} className={`lp-kind-${k.id}`} aria-hidden />
                <span>{k.label}</span>
              </button>
            );
          })}
        </div>
        <label className="ns-label" htmlFor="wt-name">
          Name
        </label>
        {/* In a row like New session's folder field (`ns-cwd` collapses in the column form). No `autoFocus`: `Modal`
            first notes the folder header to give focus back to on close, then the effect above focuses this field. */}
        <div className="ns-row">
          <input
            ref={nameRef}
            id="wt-name"
            className="field ns-cwd"
            value={nameInput}
            spellCheck={false}
            placeholder="add-more-icons"
            disabled={creating}
            onChange={(e) => setNameInput(e.target.value)}
          />
        </div>
        <dl className="wt-preview">
          <dt>Branch</dt>
          <dd>
            {placement.rule?.branchPrefix}
            {name || <span className="faint">name</span>}
          </dd>
          <dt>Folder</dt>
          <dd>
            {parent}
            {folder || <span className="faint">name</span>}
          </dd>
          <dt>From</dt>
          <dd>the latest main from the repository's remote, fetched first (else the local main branch)</dd>
        </dl>
        {sparse && (
          <ProductPicker
            cwd={cwd}
            placementPath={placement.path}
            productRoot={sparse.productRoot}
            required={sparse.requiredProducts}
            selected={extras}
            onToggle={(product) =>
              setExtras((s) => (s.includes(product) ? s.filter((p) => p !== product) : [...s, product]))
            }
            disabled={creating}
          />
        )}
        {creating && (
          <div className="wt-busy faint" role="status">
            <LoaderCircle size={13} className="spin" />
            Fetching latest main and creating worktree… (can take several minutes)
          </div>
        )}
        {error && <div className="ns-error">{error}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/**
 * Sparse placements: the rule's required products (locked) and a filterable multi-select of the other products, listed
 * by `git_worktree_products` from the local remote-tracking main. Enter in the filter toggles the first match, ↓ moves
 * into the list, ↑ from its first row returns to the filter.
 */
function ProductPicker({
  cwd,
  placementPath,
  productRoot,
  required,
  selected,
  onToggle,
  disabled,
}: {
  cwd: string;
  placementPath: string;
  productRoot: string;
  required: string[];
  selected: string[];
  onToggle: (product: string) => void;
  disabled: boolean;
}) {
  const [load, setLoad] = useState<WorktreeProducts | { error: string } | null>(null);
  const [query, setQuery] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    gitApi.worktreeProducts(cwd, placementPath).then(
      (products) => !cancelled && setLoad(products),
      (err) => !cancelled && setLoad({ error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [cwd, placementPath]);

  const requiredKeys = new Set(required.map((p) => p.toLowerCase()));
  const needle = query.trim().toLowerCase();
  const others = load && "products" in load ? load.products.filter((p) => !requiredKeys.has(p.toLowerCase())) : [];
  const matches = others.filter((p) => p.toLowerCase().includes(needle));

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const options = [...e.currentTarget.querySelectorAll<HTMLElement>("[role='option']")];
    const current = document.activeElement instanceof HTMLElement ? options.indexOf(document.activeElement) : -1;
    switch (e.key) {
      case "ArrowDown":
        options[Math.min(current + 1, options.length - 1)]?.focus();
        break;
      case "ArrowUp":
        if (current <= 0) filterRef.current?.focus();
        else options[current - 1]?.focus();
        break;
      case "Home":
        options[0]?.focus();
        break;
      case "End":
        options[options.length - 1]?.focus();
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <>
      <div className="ns-label">
        Products <span className="faint">(under {productRoot})</span>
      </div>
      <div className="wt-chips" role="group" aria-label="Products to check out">
        {required.map((p) => (
          <span key={p} className="wt-chip" title="Required by the placement's rule file">
            <Lock size={11} />
            {p}
          </span>
        ))}
        {selected.map((p) => (
          <button
            key={p}
            type="button"
            className="wt-chip wt-chip-extra"
            title={`Remove ${p}`}
            disabled={disabled}
            onClick={() => onToggle(p)}
          >
            {p}
            <X size={11} />
          </button>
        ))}
      </div>
      <input
        ref={filterRef}
        className="field"
        spellCheck={false}
        placeholder="Filter products to add"
        aria-label="Filter products to add"
        value={query}
        disabled={disabled}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            // Not the form's submit: toggle the first match.
            e.preventDefault();
            if (matches.length > 0) onToggle(matches[0]);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            listRef.current?.querySelector<HTMLElement>("[role='option']")?.focus();
          }
        }}
      />
      <div
        ref={listRef}
        className="wt-products"
        role="listbox"
        aria-multiselectable="true"
        aria-label="Extra products"
        onKeyDown={onListKeyDown}
      >
        {load === null ? (
          <div className="wt-products-note faint">
            <LoaderCircle size={13} className="spin" /> Loading products…
          </div>
        ) : "error" in load ? (
          <div className="wt-products-note wt-products-error">{load.error}</div>
        ) : matches.length === 0 ? (
          <div className="wt-products-note faint">{others.length === 0 ? "No other products" : "No matching products"}</div>
        ) : (
          matches.map((p) => {
            const chosen = selected.includes(p);
            return (
              <button
                key={p}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={chosen}
                className="ctx-item"
                disabled={disabled}
                onClick={() => onToggle(p)}
              >
                {chosen ? <Check size={13} /> : <span className="wt-check" />}
                <span className="wt-product-name">{p}</span>
              </button>
            );
          })
        )}
      </div>
      {load && "products" in load && (
        <div className="wt-hint faint">
          Listed from the local {load.baseRef}; with a remote, creating fetches the latest main first. Without extras only
          the required products are checked out.
        </div>
      )}
    </>
  );
}
