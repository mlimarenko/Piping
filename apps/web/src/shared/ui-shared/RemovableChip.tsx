import type { ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { Hint, TooltipText } from "./Hint";

export interface RemovableChipProps {
  label: ReactNode;
  /** Leading icon node (already sized by the caller, typically `h-2.5 w-2.5`). */
  icon?: ReactNode;
  /** Small dimmed prefix rendered as `sublabel:` before the label. */
  sublabel?: ReactNode;
  /** When provided, renders a trailing remove (×) button. */
  onRemove?: () => void;
  removeLabel?: string;
  /** Renders the label in a monospace face (action keys, scope literals). */
  mono?: boolean;
  title?: string;
  className?: string;
  labelClassName?: string;
}

/**
 * The shared "selected value" chip with an optional leading icon,
 * an optional dimmed `sublabel:` prefix, a truncating label and an optional
 * trailing remove button. Unifies the per-form `RuleChip` / `SelectedChips`
 * variants used by the policy builder, token scopes, filters and custom fields.
 */
const RemovableChip = ({
  label,
  icon,
  sublabel,
  onRemove,
  removeLabel,
  mono,
  title,
  className,
  labelClassName,
}: RemovableChipProps) => (
  <span
    className={cn(
      "surface-chip inline-flex max-w-full items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
      className,
    )}
  >
    {icon ? <span className="shrink-0">{icon}</span> : null}
    {sublabel ? <span className="shrink-0 text-xs text-muted-foreground">{sublabel}:</span> : null}
    {title ? <Hint passive content={title}><span tabIndex={0} className={cn("min-w-0 max-w-48 truncate", mono && "font-mono", labelClassName)}>{label}</span></Hint>
      : typeof label === "string" ? <TooltipText className={cn("max-w-48", mono && "font-mono", labelClassName)}>{label}</TooltipText>
        : <span className={cn("min-w-0 max-w-48 truncate", mono && "font-mono", labelClassName)}>{label}</span>}
    {onRemove ? (
      <button
        type="button"
        data-chip-remove=""
        onClick={event => {
          const button = event.currentTarget;
          const list = button.closest<HTMLElement>("[data-chip-list]");
          if (list && button === button.ownerDocument.activeElement) {
            const buttons = [...list.querySelectorAll<HTMLButtonElement>("[data-chip-remove]")];
            const index = buttons.indexOf(button);
            const target = buttons[index + 1] ?? buttons[index - 1] ?? button.ownerDocument.getElementById(list.dataset.chipList!);
            target?.focus();
          }
          onRemove();
        }}
        aria-label={removeLabel ?? "Remove"}
        className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-destructive active:bg-accent-active pointer-coarse:size-[44px]"
      >
        <X className="size-3.5" />
      </button>
    ) : null}
  </span>
);

export default RemovableChip;
