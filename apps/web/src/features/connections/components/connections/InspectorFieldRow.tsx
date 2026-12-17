import { Hint } from "@/shared/ui-shared/Hint";
import type { ElementType } from "react";
import { Link } from "react-router";
import { cn } from "@/shared/lib/utils";
import { InspectorCopyButton } from "@/shared/ui-shared/InspectorAction";
import InspectorFieldLabel from "@/shared/ui-shared/InspectorFieldLabel";

/** Simplified `TFunction` shape threaded through the inspector's read-only rows. */
type Translate = (k: string, opts?: Record<string, unknown>) => string;

export interface InspectorFieldRowProps {
  icon?: ElementType;
  label: string;
  help?: string;
  value?: string | null;
  showEmpty?: boolean;
  mono?: boolean;
  href?: string | null;
  t: Translate;
}

export const InspectorFieldRow = ({ icon, label, help, value, showEmpty, mono, href, t }: InspectorFieldRowProps) => {
  const populated = Boolean(value?.trim());
  if (!populated && !showEmpty) return null;
  return (
  <div className="group/inspector-row grid grid-cols-[minmax(4.5rem,32%)_minmax(0,1fr)] items-baseline gap-x-2 py-0.5 text-sm leading-5 @max-[15.5rem]:grid-cols-1">
    <div className="min-w-0 text-muted-foreground">
      <InspectorFieldLabel icon={icon} label={label} help={help} />
    </div>
    <div className="flex min-w-0 items-baseline gap-1">
      {href && populated ? (
        <Hint content={t("connections.inspector.openInInventory")}><Link
          to={href}
          className={cn("min-w-0 flex-1 whitespace-pre-wrap text-primary underline-offset-2 [overflow-wrap:anywhere] hover:underline focus-visible:underline", mono && "font-mono text-xs")}
        >
          {value}
        </Link></Hint>
      ) : (
        <span className={cn("min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]", !populated && "text-muted-foreground", mono && populated && "font-mono text-xs")}>{populated ? value : t("hostCardLayout.notSet")}</span>
      )}
      {populated && <InspectorCopyButton label={label} value={value} />}
    </div>
  </div>
  );
};
