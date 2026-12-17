import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { Hint } from "./Hint";

export interface TogglePillProps {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  /** Leading icon node (sized by caller). */
  icon?: ReactNode;
  /** Show a check for a selected bundle. */
  showCheck?: boolean;
  /** Trailing tabular-nums count. */
  count?: number;
  /** Pill shape: `full` (packs/presets) or `md` (segmented choices). */
  shape?: "full" | "md";
  /** Overrides the active palette (e.g. a destructive/deny choice). */
  activeClassName?: string;
  className?: string;
  disabled?: boolean;
  /** Hint when the label is hidden at narrow widths. */
  title?: string;
  /** Accessible name when the visible label may be hidden by responsive CSS. */
  ariaLabel?: string;
}

/** The enclosing toggle owns keyboard interaction and aria-pressed. */
export function ToggleMark({ active }: Readonly<{ active: boolean }>) {
  return <span aria-hidden className={cn(
    "flex size-[min(1rem,20px)] shrink-0 items-center justify-center rounded border",
    active ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground",
  )}>
    {active && <Check className="size-full" />}
  </span>;
}

export const TogglePill = ({
  active,
  onClick,
  children,
  icon,
  showCheck,
  count,
  shape = "full",
  activeClassName,
  className,
  disabled,
  title,
  ariaLabel,
}: TogglePillProps) => {
  const button = (
  <button
    type="button"
    aria-pressed={active}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={onClick}
    className={cn(
      "inline-flex min-h-9 max-w-full cursor-pointer items-center justify-center gap-[min(0.5rem,8px)] border px-[min(0.75rem,12px)] py-1.5 text-sm font-medium [overflow-wrap:anywhere] transition-colors disabled:cursor-not-allowed disabled:opacity-50 max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]",
      shape === "full" ? "rounded-full" : "rounded-md",
      active
        ? (activeClassName ?? "border-primary bg-accent text-accent-foreground font-semibold")
        : "border-input/30 bg-card text-muted-foreground hover:bg-accent hover:text-accent-foreground",
      showCheck && "justify-start gap-[6px] text-start font-medium max-sm:w-full max-sm:px-[8px]",
      className,
    )}
  >
    {showCheck && <ToggleMark active={active} />}
    {icon ? <span className="shrink-0">{icon}</span> : null}
    {count === undefined ? children : <span className="min-w-0 text-balance">{children}</span>}
    {count !== undefined && <span className="ms-auto shrink-0 text-xs tabular-nums">{count}</span>}
  </button>
  );
  return title ? <Hint content={title} disabled={disabled}>{button}</Hint> : button;
};

export interface TogglePillOption<TValue extends string> {
  value: TValue;
  label: ReactNode;
  icon?: ReactNode;
  count?: number;
  activeClassName?: string;
  disabled?: boolean;
}

export interface TogglePillGroupProps<TValue extends string> {
  options: readonly TogglePillOption<TValue>[];
  value: TValue;
  onValueChange: (value: TValue) => void;
  shape?: "full" | "md";
  className?: string;
}

/**
 * Single-select row of {@link TogglePill}s (segmented control / preset row).
 * For multi-select "bundle" rows where active state is derived (e.g. a pack is
 * active when its whole subset is selected), render {@link TogglePill} directly.
 */
export const TogglePillGroup = <TValue extends string>({
  options,
  value,
  onValueChange,
  shape = "md",
  className,
}: TogglePillGroupProps<TValue>) => (
  <div className={cn("flex flex-wrap gap-1.5", className)}>
    {options.map((option) => (
      <TogglePill
        key={option.value}
        active={option.value === value}
        onClick={() => onValueChange(option.value)}
        icon={option.icon}
        count={option.count}
        shape={shape}
        activeClassName={option.activeClassName}
        disabled={option.disabled}
      >
        {option.label}
      </TogglePill>
    ))}
  </div>
);
