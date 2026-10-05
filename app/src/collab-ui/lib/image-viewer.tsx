/**
 * In-app full-size image viewer (desktop replacement for upstream's Blob popup windows).
 * One module-level slot; `<ImageViewer/>` (mounted once per session pane) renders it.
 */
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useSyncExternalStore } from "react";

interface ViewerImage {
	src: string;
	alt: string;
}

let current: ViewerImage | null = null;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

export function openImageViewer(src: string, alt: string): void {
	current = { src, alt };
	emit();
}

export function closeImageViewer(): void {
	if (current === null) return;
	current = null;
	emit();
}

export function isImageViewerOpen(): boolean {
	return current !== null;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useImageViewerImage(): ViewerImage | null {
	return useSyncExternalStore(subscribe, () => current);
}

/** Overlay for the open image; click anywhere or press Esc (routed by the embedder) to close. */
export function ImageViewer({ onOpenChange }: { onOpenChange?: (open: boolean) => void }): ReactNode {
	const image = useImageViewerImage();
	useEffect(() => {
		onOpenChange?.(image !== null);
	}, [image, onOpenChange]);
	if (image === null) return null;
	return (
		<div className="cu-imgview" role="dialog" aria-label={image.alt} onClick={closeImageViewer}>
			<img className="cu-imgview-img" src={image.src} alt={image.alt} />
			<button type="button" className="cu-imgview-close" aria-label="close" onClick={closeImageViewer}>
				<X size={16} aria-hidden />
			</button>
		</div>
	);
}
