import { invoke } from "@tauri-apps/api/core";
import { createContext } from "react";
import { openImageViewer } from "../lib/image-viewer";
import { IMAGE_SLOT, imageSource } from "./imageMarkup";

export const ChatWorkspace = createContext<string | null>(null);

/** The effect owns only these inert slots, not cached HTML or images from another pane. */
export function hydrateImages(root: HTMLElement, cwd: string | null): () => void {
	const cleanup: (() => void)[] = [];
	let disposed = false;
	const observer = new IntersectionObserver(entries => {
		for (const entry of entries) {
			if (!entry.isIntersecting || disposed) continue;
			observer.unobserve(entry.target);
			mount(entry.target as HTMLElement);
		}
	}, { rootMargin: "300px" });

	function mount(slot: HTMLElement): void {
		const alt = slot.textContent || "Image";
		const source = imageSource(slot.dataset.src!, cwd);
		const unavailable = (): void => { slot.textContent = `Image unavailable: ${alt}`; };
		cleanup.push(() => { slot.textContent = alt; });
		if (!source) return unavailable();
		const button = document.createElement("button");
		button.type = "button";
		const load = async (): Promise<void> => {
			button.disabled = true;
			let src: string;
			if (source.kind === "data") {
				src = source.src;
			} else {
				let bytes: ArrayBuffer;
				try {
					bytes = await invoke<ArrayBuffer>("read_chat_image", { source });
				} catch {
					if (!disposed) unavailable();
					return;
				}
				if (disposed) return;
				src = URL.createObjectURL(new Blob([bytes]));
				cleanup.push(() => URL.revokeObjectURL(src));
			}
			const image = new Image();
			image.alt = alt;
			image.style.width = slot.dataset.width!;
			image.style.height = slot.dataset.height!;
			image.onerror = () => { if (!disposed) unavailable(); };
			image.src = src;
			if (slot.closest("a")) {
				slot.replaceChildren(image); // Preserve linked Markdown images' destination.
			} else {
				button.disabled = false;
				button.className = "tr-image-open";
				button.title = "Open full size";
				button.onclick = () => openImageViewer(src, alt);
				button.replaceChildren(image);
				slot.replaceChildren(button);
			}
		};
		if (source.kind === "remote") {
			button.textContent = `Load image from ${source.host} — ${alt}`;
			button.title = source.url;
			button.onclick = event => {
				event.preventDefault();
				event.stopPropagation();
				void load();
			};
			slot.replaceChildren(button);
		} else void load();
	}

	for (const slot of root.querySelectorAll(`.${IMAGE_SLOT}[data-src]`)) observer.observe(slot);
	return () => {
		disposed = true;
		observer.disconnect();
		for (const release of cleanup) release();
	};
}
