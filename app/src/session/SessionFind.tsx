import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { registerAction } from "../state";
import { collectFindMatches, retainFindMatch, stepFindMatch, type DomFindMatch } from "./findCore";

type FindResult = { current: number; total: number; message: string | null };
const EMPTY: FindResult = { current: 0, total: 0, message: null };

/** One controller outside retained Activities: changing the actual selection always closes find. */
export function useSessionFind(root: RefObject<HTMLDivElement | null>, selected: string | null) {
	const [owner, setOwner] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<FindResult>(EMPTY);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const restoreRef = useRef<HTMLElement | null>(null);
	const matchesRef = useRef<DomFindMatch[]>([]);
	const indexRef = useRef(-1);
	const navigateRef = useRef<(direction: 1 | -1) => void>(() => {});
	const open = owner !== null && owner === selected;
	// The shell retains its last shown pane after deselect. Ownership follows selected, never shown.
	if (owner !== null && owner !== selected) {
		setOwner(null);
		setQuery("");
		setResult(EMPTY);
	}
	const close = useCallback(() => {
		setOwner(null);
		setQuery("");
		setResult(EMPTY);
		const previous = restoreRef.current;
		if (previous?.isConnected && previous !== document.body && !previous.closest('[hidden], [style*="display: none"]')) previous.focus({ preventScroll: true });
		else {
			const pane = root.current?.querySelector('.sv-transcript[data-find-active="true"]')?.closest(".sv-pane");
			const target = pane?.querySelector<HTMLElement>('[data-keyscope="composer"] textarea') ?? pane?.querySelector<HTMLElement>(".tr-root");
			target?.focus({ preventScroll: true });
		}
	}, [root]);
	useEffect(() => {
		if (selected === null) return;
		return registerAction("session.find", () => {
			if (!open) {
				restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
				setOwner(selected);
			} else { inputRef.current?.focus(); inputRef.current?.select(); }
			return true;
		});
	}, [selected, open]);
	useEffect(() => {
		if (!open) return;
		return registerAction("session.interrupt", () => { close(); return true; });
	}, [open, close]);
	useLayoutEffect(() => {
		if (open) { inputRef.current?.focus({ preventScroll: true }); inputRef.current?.select(); }
	}, [open]);
	useEffect(() => {
		if (!open || root.current === null) return;
		const registry = globalThis.CSS?.highlights;
		if (!registry || typeof Highlight === "undefined") {
			setResult({ ...EMPTY, message: "Find highlighting is unavailable in this WebView. Update WebView2 to use session find." });
			return;
		}
		let frame = 0;
		const surface = root.current.querySelector<HTMLElement>('.sv-transcript[data-find-active="true"]');
		let observedTranscript: HTMLElement | null = null;
		let first = true;
		let ready = false;
		matchesRef.current = [];
		indexRef.current = -1;
		const publish = (): void => {
			const matches = matchesRef.current;
			const current = matches[indexRef.current];
			const all = new Highlight();
			for (const match of matches) all.add(match.range);
			const active = new Highlight();
			active.priority = 1;
			if (current) active.add(current.range);
			registry.set("session-find", all);
			registry.set("session-find-current", active);
			setResult(previous => {
				const next = { current: current ? indexRef.current + 1 : 0, total: matches.length, message: null };
				return previous.current === next.current && previous.total === next.total && previous.message === null ? previous : next;
			});
		};
		const reveal = (): void => {
			const match = matchesRef.current[indexRef.current];
			const transcript = observedTranscript;
			if (!match || !transcript) return;
			const rect = match.range.getBoundingClientRect();
			const viewport = transcript.getBoundingClientRect();
			if (rect.top < viewport.top || rect.bottom > viewport.bottom) transcript.scrollTop += rect.top - viewport.top - viewport.height / 2;
			const element = match.range.startContainer.parentElement?.closest<HTMLElement>("pre, .tv-diff, .tr-table-scroll");
			if (element && element.scrollWidth > element.clientWidth) {
				const box = element.getBoundingClientRect();
				if (rect.left < box.left || rect.right > box.right) element.scrollLeft += rect.left - box.left - box.width / 2;
			}
		};
		const scan = (): void => {
			frame = 0;
			const transcript = surface?.querySelector<HTMLElement>(".tr-root") ?? null;
			if (transcript !== observedTranscript) {
				transcriptObserver.disconnect();
				observedTranscript = transcript;
				if (transcript) transcriptObserver.observe(transcript, {
					childList: true, subtree: true, characterData: true, attributes: true,
					attributeFilter: ["open", "hidden", "class", "style", "aria-hidden", "data-session-find"],
				});
			}
			if (transcript?.dataset.sessionFind !== "true" || surface?.dataset.findState !== "ready") {
				ready = false;
				matchesRef.current = [];
				indexRef.current = -1;
				registry.delete("session-find");
				registry.delete("session-find-current");
				setResult({ ...EMPTY, message: surface?.dataset.findError || "Loading full transcript…" });
				return;
			}
			const previous = matchesRef.current[indexRef.current] ?? null;
			ready = true;
			matchesRef.current = collectFindMatches(transcript, query);
			indexRef.current = retainFindMatch(matchesRef.current, previous, indexRef.current);
			publish();
			if (first) { first = false; if (matchesRef.current.length > 0) reveal(); }
		};
		const schedule = (): void => { if (!frame) frame = requestAnimationFrame(scan); };
		navigateRef.current = direction => {
			if (frame) { cancelAnimationFrame(frame); scan(); }
			if (!ready) return;
			indexRef.current = stepFindMatch(indexRef.current, matchesRef.current.length, direction);
			publish();
			reveal();
		};
		const transcriptObserver = new MutationObserver(schedule);
		const surfaceObserver = new MutationObserver(schedule);
		if (surface) surfaceObserver.observe(surface, {
			childList: true, attributes: true, attributeFilter: ["data-find-active", "data-find-state", "data-find-error"],
		});
		schedule();
		return () => {
			surfaceObserver.disconnect();
			transcriptObserver.disconnect();
			cancelAnimationFrame(frame);
			registry.delete("session-find");
			registry.delete("session-find-current");
			matchesRef.current = [];
			navigateRef.current = () => {};
		};
	}, [open, query, root]);
	return { open, query, setQuery, result, inputRef, close, navigate: (direction: 1 | -1) => navigateRef.current(direction) };
}

export type SessionFindController = ReturnType<typeof useSessionFind>;

export function SessionFindBar({ find }: { find: SessionFindController }): ReactNode {
	if (!find.open) return null;
	return <div className="sv-find" role="search" aria-label="Find in session">
		<Search size={14} aria-hidden />
		<input ref={find.inputRef} aria-label="Find in session" placeholder="Find in session" value={find.query}
			onChange={event => find.setQuery(event.target.value)} onKeyDown={event => {
				if (event.defaultPrevented || event.nativeEvent.isComposing) return;
				if (event.key === "Escape") {
					event.preventDefault();
					find.close();
				} else if (event.key === "Enter") {
					event.preventDefault();
					find.navigate(event.shiftKey ? -1 : 1);
				}
			}} />
		<span className="sv-find-count" role="status" aria-live="polite">{find.result.message ?? `${find.result.current} / ${find.result.total}`}</span>
		<button type="button" className="sv-btn" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!find.result.total || !!find.result.message} onClick={() => find.navigate(-1)}><ChevronUp size={16} /></button>
		<button type="button" className="sv-btn" aria-label="Next match" title="Next match (Enter)" disabled={!find.result.total || !!find.result.message} onClick={() => find.navigate(1)}><ChevronDown size={16} /></button>
		<button type="button" className="sv-btn" aria-label="Close find" title="Close find (Esc)" onClick={find.close}><X size={16} /></button>
	</div>;
}
