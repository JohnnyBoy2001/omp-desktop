/**
 * Composer mic button (leftmost in the bar): starts/stops dictation into this session's composer. While listening it is
 * accent-highlighted and its bars follow the voice level (`stt://level`). Its own component so the ~20 Hz level
 * updates re-render only the button.
 */
import { AudioLines } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { formatCombo, toggleDictation, useDictation, useKeybindings } from "../state";

export function DictationButton({ sessionId }: { sessionId: string }): ReactNode {
	const phase = useDictation(s => (s.sessionId === sessionId ? s.phase : "idle"));
	const level = useDictation(s => (s.sessionId === sessionId ? s.level : 0));
	const hold = useKeybindings()["dictation.hold"];
	const on = phase !== "idle";
	const label = on ? "Stop dictation" : hold ? `Dictate (hold ${formatCombo(hold)})` : "Dictate";
	return (
		<button
			type="button"
			className={`sv-iconbtn sv-mic${on ? " sv-iconbtn--on" : ""}${phase === "listening" ? " sv-mic--live" : ""}`}
			title={label}
			aria-label={label}
			aria-pressed={on}
			style={{ "--sv-level": Math.min(1, Math.max(0, level)) } as CSSProperties}
			// Keep the caret (and focus) in the composer: dictation inserts there.
			onMouseDown={e => e.preventDefault()}
			onClick={() => toggleDictation(sessionId)}
		>
			<AudioLines size={15} aria-hidden />
		</button>
	);
}
