/** Expanded-diagram dialog for a session pane (`owner`: the id it passes to `interceptDiagramClick`); Esc closes it while open. */
import type { ReactNode } from "react";
import { useState } from "react";
import { closeDiagramViewer, DiagramViewer } from "../collab-ui/transcript/diagram-viewer";
import { useModal } from "./modal";

export function DiagramOverlay({ owner }: { owner: string }): ReactNode {
	const [open, setOpen] = useState(false);
	useModal(open, () => closeDiagramViewer(owner));
	return <DiagramViewer owner={owner} onOpenChange={setOpen} />;
}
