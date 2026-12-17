import { Link } from "react-router";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Badge } from "@/shared/ui-primitives/badge";
import { Skeleton } from "@/shared/ui-primitives/skeleton";
import { InspectorCopyButton } from "@/shared/ui-shared/InspectorAction";
import { cn } from "@/shared/lib/utils";
import InspectorSection from "./InspectorSection";

type Translate = (k: string, opts?: Record<string, unknown>) => string;

export const SectionAction = ({ href, label }: { href: string; label: string }) => (
  <Link to={href} className="inline-flex min-h-9 items-center text-sm text-primary hover:underline">
    {label}
  </Link>
);

/* ── Row ── */

interface RelatedEntityRowProps {
  /** Lucide icon identifying the entity type. */
  icon: React.ElementType;
  /** Primary label — entity name. Always present. */
  label: string;
  /** Secondary field 1 (role, type, status …). */
  secondary1?: string;
  /** Secondary field 2 (IP, enabled/disabled …). */
  secondary2?: string;
  /** Inventory deep-link. When present (and no `onActivate`) the row/label is a
   *  `<Link>`; absent → plain. */
  href?: string | null;
  /** When provided, the clickable element calls this (opens the in-workspace edit
   *  form) instead of navigating to `href`. Takes precedence over `href`. */
  onActivate?: () => void;
  /** Link coverage. `row` keeps the legacy whole-row link; `label` leaves details interactive/selectable. */
  linkScope?: "row" | "label";
  /** Accessible label for the row (defaults to label). */
  ariaLabel?: string;
  /** Optional compact multiline details rendered under the primary row text. */
  details?: React.ReactNode;
}

/**
 * One related-entity row: a small type icon, a primary label, and up to two
 * muted secondary fields. By default, rows with `href` are a single navigation
 * target. `linkScope="label"` keeps only the primary label clickable so details
 * can contain selectable text or small inline controls.
 */
export const RelatedEntityRow = ({
  icon: Icon,
  label,
  secondary1,
  secondary2,
  href,
  onActivate,
  linkScope = "row",
  ariaLabel,
  details,
}: RelatedEntityRowProps) => {
  const secondary = [secondary1, secondary2].filter(Boolean).join(" · ");
  const labelLinkClass =
    "min-w-0 flex-1 rounded-sm text-left text-xs font-medium text-foreground [overflow-wrap:anywhere] hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
  const labelNode = linkScope === "label" && onActivate ? (
    <button type="button" onClick={onActivate} className={labelLinkClass} aria-label={ariaLabel ?? label}>
      {label}
    </button>
  ) : href && linkScope === "label" ? (
    <Link to={href} className={labelLinkClass} aria-label={ariaLabel ?? label}>
      {label}
    </Link>
  ) : (
    <span className="min-w-0 flex-1 text-xs font-medium text-foreground [overflow-wrap:anywhere]">{label}</span>
  );
  const inner = (
    <div className="flex min-w-0 items-start gap-2 py-1.5 text-xs leading-4">
      <Icon aria-hidden="true" className={cn("mt-0.5 size-3 shrink-0 text-muted-foreground", details && "text-primary")} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          {labelNode}
          {secondary && (
            <span className="max-w-[42%] text-right text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {secondary}
            </span>
          )}
        </div>
        {details && <div className="mt-1.5 space-y-1">{details}</div>}
      </div>
    </div>
  );

  const baseClass =
    "w-full rounded-sm border-b border-border/10 last:border-0 transition-colors";
  const rowLinkClass = cn(
    "block",
    baseClass,
    "hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
  );

  if (linkScope === "row" && onActivate) {
    return (
      <button type="button" onClick={onActivate} className={cn(rowLinkClass, "text-left")} aria-label={ariaLabel ?? label}>
        {inner}
      </button>
    );
  }
  if (href && linkScope === "row") {
    return (
      <Link to={href} className={rowLinkClass} aria-label={ariaLabel ?? label}>
        {inner}
      </Link>
    );
  }
  return <div className={cn(baseClass, "cursor-default")}>{inner}</div>;
};

export interface CopyableDetailRowProps {
  icon: React.ElementType;
  value: string;
  textClassName?: string;
}

export const CopyableDetailRow = ({
  icon: Icon,
  value,
  textClassName,
}: CopyableDetailRowProps) => (
    <div
      className="group/inspector-row grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-1.5 text-sm leading-5 text-muted-foreground"
      data-contact-detail-row
    >
      <Icon className="mt-0.5 size-4 text-muted-foreground/80" aria-hidden="true" />
      <span className={cn("min-w-0 cursor-text select-text break-words text-foreground/85", textClassName)}>
        {value}
      </span>
      <InspectorCopyButton value={value} />
    </div>
);

/* ── Body states ── */

const RelationSkeleton = () => (
  <div className="space-y-1.5 py-0.5">
    {[0, 1].map((i) => (
      <div key={i} className="flex items-center gap-2 py-1">
        <Skeleton className="h-3 w-3 shrink-0 rounded" />
        <Skeleton className="h-3 flex-1 rounded" />
        <Skeleton className="h-3 w-14 rounded" />
      </div>
    ))}
  </div>
);

const RelationError = ({ message }: { message: string }) => (
  <div className="flex items-center gap-1.5 py-1 text-xs text-status-negative">
    <AlertTriangle className="h-3 w-3 shrink-0" />
    <span>{message}</span>
  </div>
);

/**
 * Empty body for a relation section.
 */
const RelationEmpty = ({ text }: { text: string }) => (
  <p className="py-1 text-xs text-muted-foreground">{text}</p>
);

/* ── Section ── */

export interface RelatedEntitySectionProps<T extends { id: string }> {
  /** Section title (already translated by the caller). */
  title: string;
  /** Lucide icon component for the section header. */
  icon: React.ElementType;
  /** Unique key for expand/collapse state (matches the InspectorSection pattern). */
  sectionKey: string;
  /** Shared expand/collapse state array + toggle from the parent inspector. */
  expandedSections: string[];
  onToggle: (key: string) => void;
  /** The data items for this relation. */
  items: T[];
  /** True while the relation query is in-flight. */
  loading: boolean;
  /** Non-null if the query errored. */
  error?: Error | null;
  /** Renders a single RelatedEntityRow from an item T. */
  renderRow: (item: T) => React.ReactNode;
  /**
   * When provided, an action appears inside the expanded section. Absent → no action
   * (e.g. entity UUID not yet resolved, or read-only relation).
   */
  sectionAction?: { href: string; label: string };
  /** i18n string shown when items is empty and not loading. */
  emptyText: string;
  /**
   * Authoritative count for the badge, or undefined when not yet known.
   */
  count?: number;
  /**
   * True while the count is resolving; show a spinner instead of a number.
   */
  countLoading?: boolean;
  keepEmpty?: boolean;
  /** Translate fn for the shared error string. */
  t: Translate;
}

/**
 * Standardised inspector relation: a collapsible section with an optional body
 * action and related-entity rows. Loading shows a skeleton, empty shows muted text,
 * and a query error shows a muted inline error. There is no detach/delete affordance
 * anywhere in this component by design.
 */
const RelatedEntitySection = <T extends { id: string }>({
  title,
  icon,
  sectionKey,
  expandedSections,
  onToggle,
  items,
  loading,
  error,
  renderRow,
  sectionAction,
  emptyText,
  count,
  countLoading = false,
  keepEmpty = false,
  t,
}: RelatedEntitySectionProps<T>) => {
  if (!keepEmpty && !sectionAction && !loading && !countLoading && !error && count === 0 && items.length === 0) return null;
  return (
  <InspectorSection
    title={
      <span className="flex items-center gap-2">
        {title}
        {error ? (
          <AlertTriangle className="size-3 text-status-negative" role="img" aria-label={t("connections.inspector.relations.error")} />
        ) : (countLoading || count !== undefined) && (
          <Badge variant="secondary" className="h-4 px-1.5 text-xs">
            {countLoading ? <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" /> : count}
          </Badge>
        )}
      </span>
    }
    icon={icon}
    sectionKey={sectionKey}
    expanded={expandedSections}
    onToggle={onToggle}
  >
    {sectionAction && <SectionAction {...sectionAction} />}
    {loading ? (
      <RelationSkeleton />
    ) : error ? (
      <RelationError message={t("connections.inspector.relations.error")} />
    ) : items.length === 0 ? (
      <RelationEmpty text={emptyText} />
    ) : (
      <div className="space-y-px">{items.map(renderRow)}</div>
    )}
  </InspectorSection>
  );
};

export default RelatedEntitySection;
