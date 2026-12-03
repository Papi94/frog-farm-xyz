import type { ReactNode } from "react";
import { Icon } from "./icons";

export function PermitStamp({ children, draft = false }: { children: ReactNode; draft?: boolean }) {
  return (
    <span className="permit-stamp" data-draft={draft || undefined}>
      <Icon name="permit" />
      <span>{children}</span>
    </span>
  );
}
