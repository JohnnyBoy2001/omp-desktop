import type { ImageContent } from "@omp-desktop/collab-client";
import { X } from "lucide-react";
import type { ReactNode } from "react";

/** Shared picker/paste/drop previews for the main and subagent composers. */
export function ImageAttachments({ images, onRemove }: {
	images: readonly ImageContent[];
	onRemove(index: number): void;
}): ReactNode {
	return images.map((image, index) => (
		<span key={index} className="sv-image-thumb">
			<img src={`data:${image.mimeType};base64,${image.data}`} alt={`attachment ${index + 1}`} />
			<button type="button" aria-label="Remove image" onClick={() => onRemove(index)}>
				<X size={11} aria-hidden />
			</button>
		</span>
	));
}
