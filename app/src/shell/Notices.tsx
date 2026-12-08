/** Bottom-right notification stack. */
import { CircleAlert, Info, X } from "lucide-react";
import { dismissNotice, useNotices } from "../state";

export function Notices() {
  const notices = useNotices((s) => s.notices);
  if (notices.length === 0) return null;
  return (
    <div className="notices" role="status" aria-live="polite">
      {notices.map((n) => (
        <div key={n.id} className={`notice is-${n.kind}`}>
          {n.kind === "error" ? <CircleAlert size={15} className="notice-icon" /> : <Info size={15} className="notice-icon" />}
          <div className="notice-text">
            <div className="notice-title">{n.title}</div>
            {n.message && <div className="notice-msg">{n.message}</div>}
            {n.action && (
              <button
                type="button"
                className="notice-action"
                onClick={() => {
                  dismissNotice(n.id);
                  n.action!.onClick();
                }}
              >
                {n.action.label}
              </button>
            )}
          </div>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismissNotice(n.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
