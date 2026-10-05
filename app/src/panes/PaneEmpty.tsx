/** Shared empty/placeholder state for the right-panel tabs: icon, short title, one-line explanation, actions. */
import type { ReactNode } from "react";

type Props = { icon?: ReactNode; title: string; children?: ReactNode; actions?: ReactNode };

export function PaneEmpty({ icon, title, children, actions }: Props) {
  return (
    <div className="rp-empty">
      {icon ? <div className="rp-empty-icon" aria-hidden>{icon}</div> : null}
      <div className="rp-empty-title">{title}</div>
      {children ? <div className="rp-empty-text">{children}</div> : null}
      {actions ? <div className="rp-empty-actions">{actions}</div> : null}
    </div>
  );
}
