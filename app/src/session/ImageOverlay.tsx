/** Full-size image overlay for a session pane; Esc (session.interrupt) closes it while open. */
import type { ReactNode } from "react";
import { useState } from "react";
import { closeImageViewer, ImageViewer } from "../collab-ui/lib/image-viewer";
import { useModal } from "./modal";

export function ImageOverlay(): ReactNode {
	const [open, setOpen] = useState(false);
	useModal(open, closeImageViewer);
	return <ImageViewer onOpenChange={setOpen} />;
}
