/*
 * Desktop-only. Expanded view of a transcript diagram figure (`diagrams.ts`): one module-level slot like
 * `lib/image-viewer.tsx`, tagged with the pane that opened it. Each session pane picks an owner id, delegates
 * figure clicks to `interceptDiagramClick(e, owner)` and mounts `<DiagramViewer owner/>` inside its
 * chat-palette region (through `session/DiagramOverlay.tsx`), so only that pane renders the dialog and the
 * copy resolves the same palette tokens. The dialog is `position: fixed` over the whole window; the diagram
 * starts fitted, then wheel / drag / double-click / keyboard / toolbar zoom and pan it with a CSS transform.
 */
import { Maximize, X, ZoomIn, ZoomOut } from "lucide-react";
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { endsTextSelection } from "../lib/selection";
import { DIAGRAM_EXPAND, DIAGRAM_RESIZED, DIAGRAM_SLOT } from "./diagrams";
import "./diagram-viewer.css";

interface OpenDiagram {
	/** The transcript's `figure.tr-diagram`; never mutated, re-copied when a re-theme swaps its SVG. */
	figure: HTMLElement;
	/** Focus to restore on close. */
	opener: Element | null;
	/** Id of the pane that opened it; only that pane's `DiagramViewer` renders it. */
	owner: string;
	/** Dialog key: every open request gets fresh view state. */
	seq: number;
}

let current: OpenDiagram | null = null;
let openSeq = 0;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** Close the open diagram; with `owner`, only when that pane opened it (a pane hiding or unmounting). */
export function closeDiagramViewer(owner?: string): void {
	if (current === null || (owner !== undefined && current.owner !== owner)) return;
	current = null;
	emit();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * Delegated pane click handler (survives `Markdown` replacing its innerHTML and re-themes swapping the SVG): the
 * expand button, or a click on a hydrated figure that is not on a link and did not end a text selection, opens
 * the viewer in pane `owner`. Skips clicks a previous handler already claimed (`interceptLinkClick`).
 */
export function interceptDiagramClick(e: MouseEvent<HTMLElement>, owner: string): void {
	if (e.defaultPrevented || e.button !== 0 || !(e.target instanceof Element)) return;
	const target = e.target;
	const slot = target.closest<HTMLElement>(`.${DIAGRAM_SLOT}[data-dg-state="done"]`);
	if (!slot || !e.currentTarget.contains(slot)) return;
	const figure = slot.querySelector<HTMLElement>(":scope > figure.tr-diagram");
	if (!figure) return;
	// A <button> never ends a text selection, and keyboard activation must not be mistaken for one.
	if (!target.closest(`.${DIAGRAM_EXPAND}`)) {
		if (!figure.contains(target) || target.closest("a") || endsTextSelection(e)) return;
	}
	current = { figure, opener: document.activeElement, owner, seq: ++openSeq };
	emit();
}

// ---- the copy ----

let copySeq = 0;

/**
 * Copy of the figure's SVG under a fresh `data-dg` scope. The sanitizer prefixed every id (and so every
 * `url(#…)` / `href="#…"` reference and `#id` selector), keyframes name and `@scope ([data-dg="…"])` rule with
 * the figure's scope id; renaming that token makes the copy's references resolve to its own defs (the original
 * keeps the same ids in the transcript) and its styles apply to the copy alone.
 */
function copySvg(figure: HTMLElement): { svg: SVGSVGElement; scope: string } | null {
	const from = figure.dataset.dg;
	const source = figure.querySelector(":scope > svg");
	if (!from || !/^[\w-]+$/.test(from) || !(source instanceof SVGSVGElement)) return null;
	const scope = `dgv${++copySeq}`;
	const token = new RegExp(`\\b${from}(?=["'-])`, "g");
	const svg = source.cloneNode(true) as SVGSVGElement;
	for (const el of [svg, ...svg.querySelectorAll("*")]) {
		for (const attr of Array.from(el.attributes)) {
			const next = attr.value.replace(token, scope);
			if (next !== attr.value) attr.value = next;
		}
		if (el.localName === "style" && el.textContent) el.textContent = el.textContent.replace(token, scope);
	}
	return { svg, scope };
}

interface Size {
	w: number;
	h: number;
}

/** Intrinsic px size: numeric width/height, completed from the viewBox aspect; else the size it renders at. */
function naturalSize(svg: SVGSVGElement, rendered: SVGSVGElement): Size {
	const px = (name: string): number | null => {
		const value = svg.getAttribute(name);
		return value !== null && /^\s*\d+(?:\.\d+)?(?:px)?\s*$/.test(value) ? Number.parseFloat(value) : null;
	};
	let w = px("width");
	let h = px("height");
	const box = svg.viewBox.baseVal;
	if (box && box.width > 0 && box.height > 0) {
		if (w === null && h === null) {
			w = box.width;
			h = box.height;
		} else if (w === null && h !== null) {
			w = (h * box.width) / box.height;
		} else if (h === null && w !== null) {
			h = (w * box.height) / box.width;
		}
	}
	if (w && h) return { w, h };
	const rect = rendered.getBoundingClientRect();
	return { w: rect.width || 300, h: rect.height || 150 };
}

// ---- view math ----

interface View {
	scale: number;
	x: number;
	y: number;
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 20;
/** Fitting scales small diagrams up, but not beyond this. */
const MAX_FIT_SCALE = 4;
const FIT_MARGIN = 24;
const STEP = 1.25;
const PAN_STEP = 48;

function clampScale(scale: number): number {
	return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function fitted(stage: HTMLElement, size: Size): View {
	const w = stage.clientWidth;
	const h = stage.clientHeight;
	const scale = clampScale(Math.min((w - 2 * FIT_MARGIN) / size.w, (h - 2 * FIT_MARGIN) / size.h, MAX_FIT_SCALE));
	return { scale, x: (w - size.w * scale) / 2, y: (h - size.h * scale) / 2 };
}

/** `view` rescaled to `scale` with the stage point (px, py) kept in place. */
function zoomedAt(view: View, scale: number, px: number, py: number): View {
	const next = clampScale(scale);
	const k = next / view.scale;
	return { scale: next, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

// ---- dialog ----

function DiagramDialog({ open }: { open: OpenDiagram }): ReactNode {
	const dialogRef = useRef<HTMLDivElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const figureRef = useRef<HTMLElement>(null);
	const size = useRef<Size>({ w: 0, h: 0 });
	/** True until the user zooms or pans; while set, a resize re-fits. */
	const fitMode = useRef(true);
	const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
	const backdropPress = useRef(false);
	const [view, setView] = useState<View | null>(null);
	const [dragging, setDragging] = useState(false);

	const fit = useCallback((): void => {
		const stage = stageRef.current;
		if (!stage || size.current.w === 0) return;
		fitMode.current = true;
		setView(fitted(stage, size.current));
	}, []);

	/** Zoom by `factor` around a client point (default: the stage centre). */
	const zoomBy = useCallback((factor: number, clientX?: number, clientY?: number): void => {
		const stage = stageRef.current;
		if (!stage) return;
		const rect = stage.getBoundingClientRect();
		const px = clientX === undefined ? rect.width / 2 : clientX - rect.left;
		const py = clientY === undefined ? rect.height / 2 : clientY - rect.top;
		fitMode.current = false;
		setView(v => (v ? zoomedAt(v, v.scale * factor, px, py) : v));
	}, []);

	const actualSize = useCallback((): void => {
		const stage = stageRef.current;
		if (!stage) return;
		fitMode.current = false;
		setView(v => (v ? zoomedAt(v, 1, stage.clientWidth / 2, stage.clientHeight / 2) : v));
	}, []);

	const pan = useCallback((dx: number, dy: number): void => {
		fitMode.current = false;
		setView(v => (v ? { ...v, x: v.x + dx, y: v.y + dy } : v));
	}, []);

	// Copy the figure in, and again whenever its slot re-mounts it (official mermaid re-theme).
	useLayoutEffect(() => {
		const { figure } = open;
		const mount = (): boolean => {
			const target = figureRef.current;
			const rendered = figure.querySelector(":scope > svg");
			const copy = copySvg(figure);
			if (!target || !copy || !(rendered instanceof SVGSVGElement)) return false;
			const { svg } = copy;
			let next = naturalSize(svg, rendered);
			target.className = `${figure.className} dgv-figure`;
			target.dataset.dg = copy.scope;
			const setSize = (s: Size): void => {
				svg.style.width = `${s.w}px`;
				svg.style.height = `${s.h}px`;
			};
			svg.style.maxWidth = "none";
			svg.style.minWidth = "0";
			setSize(next);
			target.replaceChildren(svg);
			if (!(svg.viewBox.baseVal?.width > 0)) {
				// No viewBox: contents do not scale with the box, and may reach past it.
				try {
					const box = svg.getBBox();
					next = { w: Math.max(next.w, box.x + box.width), h: Math.max(next.h, box.y + box.height) };
					setSize(next);
				} catch {
					// Not rendered (e.g. display: none); keep the measured size.
				}
			}
			size.current = next;
			if (fitMode.current) fit();
			return true;
		};
		if (!mount()) {
			closeDiagramViewer();
			return;
		}
		const slot = figure.parentElement;
		slot?.addEventListener(DIAGRAM_RESIZED, mount);
		return () => slot?.removeEventListener(DIAGRAM_RESIZED, mount);
	}, [open, fit]);

	// Re-fit on window / panel resize while the user has not zoomed or panned.
	useEffect(() => {
		const stage = stageRef.current;
		if (!stage) return;
		const observer = new ResizeObserver(() => {
			if (fitMode.current) fit();
		});
		observer.observe(stage);
		return () => observer.disconnect();
	}, [fit]);

	// Wheel (and ctrl+wheel / trackpad pinch) zooms at the cursor; non-passive so it can cancel page zoom.
	useEffect(() => {
		const stage = stageRef.current;
		if (!stage) return;
		const onWheel = (e: WheelEvent): void => {
			e.preventDefault();
			const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? stage.clientHeight : 1;
			zoomBy(Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
		};
		stage.addEventListener("wheel", onWheel, { passive: false });
		return () => stage.removeEventListener("wheel", onWheel);
	}, [zoomBy]);

	// Focus the dialog on open; give focus back on close.
	useEffect(() => {
		dialogRef.current?.focus({ preventScroll: true });
		const opener = open.opener;
		return () => {
			if ((opener instanceof HTMLElement || opener instanceof SVGElement) && opener.isConnected && opener !== document.body) {
				opener.focus({ preventScroll: true });
			}
		};
	}, [open]);

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		if (e.key === "Tab") {
			const dialog = dialogRef.current;
			const items = dialog ? Array.from(dialog.querySelectorAll<HTMLElement>("button:not(:disabled)")) : [];
			const first = items[0];
			const last = items[items.length - 1];
			if (!first || !last) return;
			const active = document.activeElement;
			if (e.shiftKey ? active === first || active === dialog : active === last) {
				e.preventDefault();
				(e.shiftKey ? last : first).focus();
			}
			return;
		}
		if (e.ctrlKey || e.altKey || e.metaKey) return;
		const step = e.shiftKey ? PAN_STEP * 4 : PAN_STEP;
		switch (e.key) {
			case "+":
			case "=":
				zoomBy(STEP);
				break;
			case "-":
			case "_":
				zoomBy(1 / STEP);
				break;
			case "0":
				fit();
				break;
			case "1":
				actualSize();
				break;
			// Arrows move the viewport: the diagram slides the other way.
			case "ArrowLeft":
				pan(step, 0);
				break;
			case "ArrowRight":
				pan(-step, 0);
				break;
			case "ArrowUp":
				pan(0, step);
				break;
			case "ArrowDown":
				pan(0, -step);
				break;
			default:
				return;
		}
		e.preventDefault();
	};

	const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
		if (e.button !== 0) return;
		drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
	};

	const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
		const d = drag.current;
		if (!d || d.id !== e.pointerId) return;
		const dx = e.clientX - d.x;
		const dy = e.clientY - d.y;
		if (!d.moved) {
			// A press that does not move stays a click (links inside the SVG keep working).
			if (Math.hypot(dx, dy) < 3) return;
			d.moved = true;
			e.currentTarget.setPointerCapture(e.pointerId);
			setDragging(true);
		}
		d.x = e.clientX;
		d.y = e.clientY;
		pan(dx, dy);
	};

	const endDrag = (e: PointerEvent<HTMLDivElement>): void => {
		if (drag.current?.id !== e.pointerId) return;
		drag.current = null;
		setDragging(false);
	};

	const kind = open.figure.classList.contains("tr-diagram--svg") ? "SVG" : "Mermaid";
	const scale = view?.scale ?? 1;
	return (
		<div
			className="dgv"
			onPointerDown={e => {
				backdropPress.current = e.target === e.currentTarget;
			}}
			onClick={e => {
				// Only a press and release both on the backdrop closes; drags out of the panel do not.
				if (backdropPress.current && e.target === e.currentTarget) closeDiagramViewer();
			}}
		>
			<div
				ref={dialogRef}
				className="dgv-panel"
				role="dialog"
				aria-modal="true"
				aria-label={`${kind} diagram`}
				tabIndex={-1}
				onKeyDown={onKeyDown}
			>
				<div className="dgv-bar">
					<span className="dgv-title">{kind} diagram</span>
					<span className="dgv-hint">Scroll to zoom · drag to pan · 0 fit · 1 actual size</span>
					<div className="dgv-tools" role="toolbar" aria-label="Zoom">
						<button type="button" className="dgv-btn" title="Zoom out (−)" aria-label="Zoom out" disabled={scale <= MIN_SCALE} onClick={() => zoomBy(1 / STEP)}>
							<ZoomOut size={15} aria-hidden />
						</button>
						<span className="dgv-zoom">{Math.round(scale * 100)}%</span>
						<button type="button" className="dgv-btn" title="Zoom in (+)" aria-label="Zoom in" disabled={scale >= MAX_SCALE} onClick={() => zoomBy(STEP)}>
							<ZoomIn size={15} aria-hidden />
						</button>
						<button type="button" className="dgv-btn" title="Fit to window (0)" aria-label="Fit to window" onClick={fit}>
							<Maximize size={15} aria-hidden />
						</button>
						<button type="button" className="dgv-btn dgv-btn--text" title="Actual size (1)" aria-label="Actual size" onClick={actualSize}>
							1:1
						</button>
					</div>
					<button type="button" className="dgv-btn" title="Close (Esc)" aria-label="Close" onClick={() => closeDiagramViewer()}>
						<X size={15} aria-hidden />
					</button>
				</div>
				{/* The slot class supplies the private --dg-* colours and paint containment of transcript slots. */}
				<div
					ref={stageRef}
					className={`${DIAGRAM_SLOT} dgv-stage${dragging ? " dgv-stage--dragging" : ""}`}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={endDrag}
					onPointerCancel={endDrag}
					onDoubleClick={e => zoomBy(e.shiftKey ? 1 / 2 : 2, e.clientX, e.clientY)}
					onDragStart={e => e.preventDefault()}
				>
					<figure
						ref={figureRef}
						style={view ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` } : { visibility: "hidden" }}
					/>
				</div>
			</div>
		</div>
	);
}

/**
 * Pane `owner`'s dialog for the open diagram (null when another pane opened it); Esc is routed by the embedder
 * (`useModal`), the backdrop and close button close it. The effect cleanup closes it when the pane unmounts or
 * is hidden (React <Activity> tears effects down), so it never stays over another session.
 */
export function DiagramViewer({ owner, onOpenChange }: { owner: string; onOpenChange?: (open: boolean) => void }): ReactNode {
	const stored = useSyncExternalStore(subscribe, () => current);
	const open = stored?.owner === owner ? stored : null;
	useEffect(() => {
		onOpenChange?.(open !== null);
	}, [open, onOpenChange]);
	useEffect(() => () => closeDiagramViewer(owner), [owner]);
	return open === null ? null : <DiagramDialog key={open.seq} open={open} />;
}
