import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { cn } from "@/shared/lib/utils";
import { useUnsavedChangesGuard } from "@/shared/ui-shared/useUnsavedChangesGuard";
import PageChrome from "./PageChrome";

/**
 * One breadcrumb entry in the editor header. `onClick` (or `to` handled by the
 * caller) navigates back to an ancestor list; the last entry is the current
 * entity and renders as plain text.
 */
export interface EntityEditorBreadcrumb {
  /** Stable identity for the React key; unique among the crumbs in a trail. */
  key: string;
  label: ReactNode;
  onClick?: () => void;
}

/**
 * Canonical entity editor shell. Routed editors portal their title and
 * breadcrumb/back actions to TopBar; embedded editors own a local h2.
 * Natural-height fields and the adjacent Save/Cancel
 * footer — so every domain editor (inventory resources, playbooks, access,
 * webhooks, …) can adopt the same structure instead of each growing its own
 * form core. It carries no form state and no data access.
 *
 */
export interface EntityEditorPageProps {
  scope: "routed" | "embedded";
  /** Primary heading (entity name / "New <entity>"). */
  title: ReactNode;
  /** Optional sub-heading under the title. */
  description?: ReactNode;
  /** Ancestor crumbs rendered between the back button and the title. */
  breadcrumbs?: EntityEditorBreadcrumb[];
  /** Back affordance behaviour (navigate to list / pop the inline create stack). */
  onBack: () => void;
  /** Accessible + visible label for the back button. */
  backLabel: string;
  /** Breadcrumb nav accessible name. */
  breadcrumbLabel?: string;
  /** Editor body. */
  children: ReactNode;
  /** Replaces the whole footer when supplied. */
  footer?: ReactNode;
  /** Editors without a native form handle the save action directly. */
  onSave?: () => void;
  saveFormId?: string;
  saveLabel?: string;
  saving?: boolean;
  saveDisabled?: boolean;
  /** Default footer: Cancel action; falls back to `onBack`. */
  onCancel?: () => void;
  cancelLabel?: string;
  /** When true, shows the unsaved-changes banner and registers `beforeunload`. */
  dirty?: boolean;
  /** Banner text shown while `dirty`. */
  dirtyMessage?: string;
  /** Page-level error/alerts rendered above the body. */
  error?: ReactNode;
  className?: string;
  bodyClassName?: string;
  testId?: string;
}

const EntityEditorPage = ({
  scope,
  title,
  description,
  breadcrumbs,
  onBack,
  backLabel,
  breadcrumbLabel,
  children,
  footer,
  onSave,
  saveFormId,
  saveLabel = "Save",
  saving = false,
  saveDisabled = false,
  onCancel,
  cancelLabel = "Cancel",
  dirty = false,
  dirtyMessage,
  error,
  className,
  bodyClassName,
  testId = "entity-editor-page",
}: EntityEditorPageProps) => {
  const { allowExit, confirmExit, discardDialog } = useUnsavedChangesGuard(dirty, saving);
  const rootRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLElement>(null);

  // A sticky footer overlays the bottom of the scrollport, so the browser's
  // own focus scrolling can leave the focused field behind the buttons. Pad the
  // scrollport by the footer height while it is sticky; a static footer (large
  // text, narrow editor) is already in flow and needs no padding.
  useLayoutEffect(() => {
    let scroller = rootRef.current?.parentElement;
    while (scroller) {
      const overflowY = getComputedStyle(scroller).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") break;
      scroller = scroller.parentElement;
    }
    const footer = footerRef.current;
    if (!scroller || !footer) return;
    const previous = scroller.style.scrollPaddingBottom;
    const update = () => {
      const sticky = getComputedStyle(footer).position === "sticky";
      scroller.style.scrollPaddingBottom = sticky ? `${Math.ceil(footer.getBoundingClientRect().height) + 8}px` : previous;
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(footer);
    return () => {
      observer?.disconnect();
      scroller.style.scrollPaddingBottom = previous;
    };
  }, []);

  const navigation = <>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1.5 text-sm text-muted-foreground"
          disabled={saving}
          onClick={() => { if (dirty && !allowExit.current) confirmExit(onBack); else onBack(); }}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {backLabel}
        </Button>

        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav
            aria-label={breadcrumbLabel ?? backLabel}
            className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
          >
            {breadcrumbs.map((crumb, index) => (
              <span key={crumb.key} className="flex min-w-0 items-center gap-1.5">
                {index > 0 && <span aria-hidden>›</span>}
                {crumb.onClick ? (
                  <button
                    type="button"
                    disabled={saving}
                    className="truncate rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      const action = crumb.onClick!;
                      if (dirty && !allowExit.current) confirmExit(action);
                      else action();
                    }}
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span className="truncate">{crumb.label}</span>
                )}
              </span>
            ))}
          </nav>
        )}

  </>;
  return (
    <div
      ref={rootRef}
      data-slot="entity-editor-page"
      data-testid={testId}
      className={cn("@container flex min-h-0 min-w-0 w-full flex-col", className)}
    >
      {scope === "routed" ? <PageChrome title={title} description={description} actions={navigation} /> :
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-4 pb-6">
        {navigation}
        <div className="flex min-w-0 basis-full flex-col gap-2">
          <h2 tabIndex={-1} className="break-words text-xl font-semibold tracking-tight text-foreground outline-none">
            {title}
          </h2>
          {description && (
            <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
      </header>}

      {error && <div className="shrink-0 pt-4">{error}</div>}

      {dirty && dirtyMessage && (
        <output
          className="mt-4 mb-3 block rounded-md border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-xs text-status-warning"
        >
          {dirtyMessage}
        </output>
      )}

      <div className={cn("@container min-w-0 pb-2", bodyClassName)}>
        {children}
      </div>

      <footer
        ref={footerRef}
        onClickCapture={event => {
          const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-editor-cancel]");
          if (button && saving) { event.preventDefault(); event.stopPropagation(); return; }
          if (!button || !dirty || allowExit.current) return;
          event.preventDefault(); event.stopPropagation();
          confirmExit(() => button.click());
        }}
        className="@max-[16rem]:static sticky bottom-0 z-10 mt-[min(1rem,16px)] shrink-0 border-t border-border bg-background py-[min(1rem,16px)]"
      >
        <ActionGroup align="end">
        {footer ?? (
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => { const action = onCancel ?? onBack; if (dirty && !allowExit.current) confirmExit(action); else action(); }}
              disabled={saving}
            >
              {cancelLabel}
            </Button>
            {(onSave || saveFormId) && (
              <Button
                type={saveFormId ? "submit" : "button"}
                form={saveFormId}
                onClick={saveFormId ? undefined : onSave}
                disabled={saving || saveDisabled}
              >
                {saveLabel}
              </Button>
            )}
          </>
        )}
        </ActionGroup>
      </footer>
      {discardDialog}
    </div>
  );
};

export default EntityEditorPage;
