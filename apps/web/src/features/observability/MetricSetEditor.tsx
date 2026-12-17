import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { RequireCapability } from "@/shared/auth/permissions";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { notify } from "@/shared/lib/notifications";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Hint } from "@/shared/ui-shared/Hint";
import ReorderControls from "@/shared/ui-shared/ReorderControls";
import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import FormSelect from "@/shared/ui-shared/FormSelect";
import EntitySelect from "@/shared/ui-shared/EntitySelect";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import PageState from "@/shared/ui-shared/PageState";
import {
  createMetricSet,
  createMetricSetItem,
  deleteMetricSetItem,
  listMetricQueries,
  listMetricSets,
  updateMetricSet,
  updateMetricSetItem,
  type MetricSetDetail,
  type MetricSetItemEntry,
  type MetricSetListResponse,
  type MetricSetRequest,
} from "@/features/observability/api";
import { METRIC_QUERIES_KEY, METRIC_SETS_KEY, invalidateInspectorMetricCaches } from "./keys";
import { replaceById } from "./metricHelpers";
import {
  OBSERVABILITY_ENTITY_ROUTES,
  observabilityListHref,
  observabilityRecordHref,
} from "./observabilityRoutes";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const { base: METRIC_SETS_BASE, view: METRIC_SETS_VIEW } = OBSERVABILITY_ENTITY_ROUTES.metricSets;

const MetricSetForm = ({ item }: { item: MetricSetDetail | null }) => {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const requiredAction = item ? "UPDATE" : "CREATE";
  const [name, setName] = useState(item?.name ?? "");
  const [slug, setSlug] = useState(item?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(!!item);
  const [description, setDescription] = useState(item?.description ?? "");
  const [enabled, setEnabled] = useState(item?.enabled ?? true);
  const [addQueryId, setAddQueryId] = useState("");
  // One reorder is one owning pending operation: a single mutation observer's
  // `isPending` only tracks its latest call, so sequential writes need their
  // own lock until every write and the authoritative refresh settles.
  const [reorderPending, setReorderPending] = useState(false);

  const back = () => {
    if (busy) return;
    void navigate(item ? observabilityRecordHref(METRIC_SETS_BASE, item.id) : observabilityListHref(METRIC_SETS_VIEW));
  };

  const effectiveSlug = slugTouched ? slug : slugify(name);

  const queriesQuery = useQuery({
    queryKey: METRIC_QUERIES_KEY,
    queryFn: () => listMetricQueries(),
    enabled: !!item,
    staleTime: 60_000,
  });
  const metricQueries = useMemo(() => queriesQuery.data?.items ?? [], [queriesQuery.data]);

  // Re-read the edited set from the live list cache so item add/remove/toggle
  // mutations (which invalidate METRIC_SETS_KEY) reflect immediately — the
  // `item` prop is only a snapshot from when the page loaded.
  const setsQuery = useQuery({
    queryKey: METRIC_SETS_KEY,
    queryFn: () => listMetricSets(),
    enabled: !!item,
    staleTime: 60_000,
  });
  const liveSet = useMemo<MetricSetDetail | null>(() => {
    if (!item) return null;
    return setsQuery.data?.items.find((s) => s.id === item.id) ?? item;
  }, [item, setsQuery.data]);

  const items = useMemo<MetricSetItemEntry[]>(
    () => [...(liveSet?.items ?? [])].sort((a, b) => a.sort_order - b.sort_order),
    [liveSet?.items],
  );
  const usedQueryIds = useMemo(() => new Set(items.map((i) => i.metric_query_id)), [items]);
  const availableQueries = metricQueries.filter((q) => !usedQueryIds.has(q.id));
  const availabilityIds = new Set(metricQueries.filter((q) => q.enabled && q.semantic === "availability").map((q) => q.id));
  const activeAvailabilityId = items.find((entry) => entry.show_in_list && availabilityIds.has(entry.metric_query_id))?.id;

  const invalidateSets = () => {
    invalidateInspectorMetricCaches(qc);
    return qc.invalidateQueries({ queryKey: METRIC_SETS_KEY });
  };
  const reportFailure = () => notify("error", t("observability.set.writeFailed"));

  const setMutation = useApiMutation({
    mutationFn: (body: MetricSetRequest) => {
      // Re-check at submit: the right can be revoked while the editor is open.
      if (!can(requiredAction, "MONITORING", "entry")) throw new Error("Permission removed");
      return item ? updateMetricSet(item.id, body) : createMetricSet(body);
    },
    onSuccess: (saved) => {
      qc.setQueryData<MetricSetListResponse>(METRIC_SETS_KEY, (current) => {
        const rows = current?.items ?? [];
        const known = rows.some((row) => row.id === saved.id);
        const items = known ? replaceById(rows, saved) : [...rows, saved];
        return { items, total: known ? (current?.total ?? rows.length) : (current?.total ?? rows.length) + 1 };
      });
      void invalidateSets();
      notify(
        "success",
        item
          ? t("observability.set.updated", { defaultValue: "Set saved" })
          : t("observability.set.created", { defaultValue: "Set created" }),
      );
    },
    onError: reportFailure,
  });

  const addItemMutation = useApiMutation({
    mutationFn: (metricQueryId: string) => {
      if (!can("UPDATE", "MONITORING", "entry")) throw new Error("Permission removed");
      return createMetricSetItem(item!.id, {
        metric_query_id: metricQueryId,
        show_in_inspector: true,
        show_in_list: true,
        show_in_hover: false,
        list_render: "auto",
        sort_order: items.length,
      });
    },
    onSuccess: async () => {
      await invalidateSets();
      setAddQueryId("");
    },
    onError: reportFailure,
  });

  const patchItemMutation = useApiMutation({
    mutationFn: ({
      entry,
      patch,
    }: {
      entry: MetricSetItemEntry;
      patch: Partial<
        Pick<
          MetricSetItemEntry,
          "show_in_inspector" | "show_in_list" | "show_in_hover" | "list_render" | "sort_order"
        >
      >;
    }) => {
      if (!can("UPDATE", "MONITORING", "entry")) throw new Error("Permission removed");
      return updateMetricSetItem(item!.id, entry.id, {
        metric_query_id: entry.metric_query_id,
        show_in_inspector: patch.show_in_inspector ?? entry.show_in_inspector,
        show_in_list: patch.show_in_list ?? entry.show_in_list,
        show_in_hover: patch.show_in_hover ?? entry.show_in_hover,
        list_render: patch.list_render ?? entry.list_render,
        sort_order: patch.sort_order ?? entry.sort_order,
        label_override: entry.label_override,
        unit_override: entry.unit_override,
      });
    },
    onSuccess: () => invalidateSets(),
    onError: reportFailure,
  });

  const removeItemMutation = useApiMutation({
    mutationFn: (itemId: string) => {
      if (!can("UPDATE", "MONITORING", "entry")) throw new Error("Permission removed");
      return deleteMetricSetItem(item!.id, itemId);
    },
    onSuccess: () => invalidateSets(),
    onError: reportFailure,
  });

  const busy = reorderPending || setMutation.isPending || addItemMutation.isPending || patchItemMutation.isPending || removeItemMutation.isPending;
  const itemTrigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (busy) return;
    const target = itemTrigger.current;
    itemTrigger.current = null;
    if (!target?.isConnected || document.activeElement !== document.body) return;
    target.focus();
  }, [busy]);
  const changeVisibility = (entry: MetricSetItemEntry, patch: Partial<Pick<MetricSetItemEntry, "show_in_inspector" | "show_in_list" | "show_in_hover">>) => {
    if (busy) return;
    const active = document.activeElement;
    if (active instanceof HTMLButtonElement && active.role === "switch") itemTrigger.current = active;
    patchItemMutation.mutate({ entry, patch });
  };
  const saveSet = () => {
    if (!canSaveSet) return;
    setMutation.mutate({
      name: name.trim(),
      slug: effectiveSlug,
      description: description.trim() || null,
      enabled,
    }, { onSuccess: (saved) => { void navigate(observabilityRecordHref(METRIC_SETS_BASE, saved.id)); } });
  };

  const canSaveSet = !!name.trim() && !!effectiveSlug && !busy;

  // Adjacent reorder against the RENDERED order. Derive each target position
  // from the reordered list and assign distinct values from the first row's
  // baseline, writing only rows whose persisted value actually changes. This
  // remains correct when seeded/added rows share a `sort_order` (the add path
  // can collide after a delete); swapping two equal integers would be a no-op.
  const moveItem = async (entry: MetricSetItemEntry, offset: -1 | 1) => {
    if (busy) return;
    const index = items.findIndex((candidate) => candidate.id === entry.id);
    if (index < 0 || !items[index + offset]) return;
    const reordered = [...items];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(index + offset, 0, moved!);
    const base = items[0]?.sort_order ?? 0;
    const changes = reordered
      .map((candidate, position) => ({ candidate, sortOrder: base + position }))
      .filter(({ candidate, sortOrder }) => candidate.sort_order !== sortOrder);
    setReorderPending(true);
    try {
      // Sequential bounded writes: one canonical per-item update at a time, so
      // no out-of-order completion can clear the lock against a half-written
      // order. A rejection stops the remaining writes; the existing onError
      // reports the real partial failure and the final refresh shows it.
      for (const { candidate, sortOrder } of changes) {
        try {
          await patchItemMutation.mutateAsync({ entry: candidate, patch: { sort_order: sortOrder } });
        } catch {
          break;
        }
      }
    } finally {
      try {
        await invalidateSets();
      } finally {
        setReorderPending(false);
      }
    }
  };

  // Only the editable detail fields participate in the unsaved-changes guard:
  // item add/remove/toggle persist immediately, so they must not mark the page
  // dirty (which is why this is passed explicitly, mirroring the editors that
  // own the same EntityEditorPage chrome).
  const baselineDetails = {
    name: item?.name ?? "",
    slug: item?.slug ?? "",
    description: item?.description ?? "",
    enabled: item?.enabled ?? true,
  };
  const dirty =
    JSON.stringify({ name, slug: effectiveSlug, description, enabled }) !==
    JSON.stringify(baselineDetails);

  return (
    <EntityEditorPage scope="routed"
      dirtyMessage={t("editor.unsavedChanges")}
      title={t(item ? "observability.set.editTitle" : "observability.set.createTitle")}
      description={t("observability.set.dialogDescription", {
        defaultValue: "A named bundle of metric queries shown together in inspectors.",
      })}
      onBack={back}
      backLabel={t("back")}
      onCancel={back}
      cancelLabel={t("cancel")}
      onSave={saveSet}
      saveLabel={item ? t("save") : t("create")}
      saving={busy}
      saveDisabled={!canSaveSet}
      dirty={dirty}
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-4">
        <div className="grid gap-3">
          <FormGrid className="gap-4 sm:grid-cols-2">
            <FormField htmlFor="metric-set-name" label={t("observability.set.name", { defaultValue: "Name" })} required>
              <Input id="metric-set-name" value={name} onChange={(e) => { if (!busy) setName(e.target.value); }} />
            </FormField>
            <FormField htmlFor="metric-set-slug" label={t("observability.set.slug", { defaultValue: "Slug" })} required>
              <Input
                className="font-mono"
                value={effectiveSlug}
                id="metric-set-slug"
                onChange={(e) => {
                  if (busy) return;
                  setSlug(e.target.value);
                  setSlugTouched(true);
                }}
              />
            </FormField>
          </FormGrid>
          <FormField htmlFor="metric-set-description" label={t("observability.set.description", { defaultValue: "Description" })}>
            <Input
              value={description}
              id="metric-set-description"
              onChange={(e) => { if (!busy) setDescription(e.target.value); }}
            />
          </FormField>
          <SwitchRow label={t("observability.set.enabled")} checked={enabled} disabled={busy} onCheckedChange={setEnabled} />
        </div>

        {/* Items can only be managed once the set exists (needs an id). */}
        {item ? (
          <div className="grid min-w-0 gap-2 border-t border-border pt-3">
            <h2 className="text-sm font-semibold">{t("observability.set.items")}</h2>
            <p className="text-xs text-muted-foreground">{t("observability.set.itemsAutosave")}</p>
            <p className="text-xs text-muted-foreground">{t("observability.set.availabilityHint")}</p>

            {items.length === 0 && (
              <p className="py-3 text-sm text-muted-foreground">
                {t("observability.set.noItems", { defaultValue: "No metrics yet." })}
              </p>
            )}
            <div
              role="list"
              aria-label={t("observability.set.items")}
              className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 @[62rem]:grid-cols-[auto_minmax(10rem,1fr)_auto_auto_8rem_auto_auto]"
            >
              {items.map((entry, index) => (
                <div
                  key={entry.id}
                  role="listitem"
                  aria-labelledby={`metric-${entry.id}`}
                  className="col-span-full grid min-w-0 grid-cols-subgrid items-center gap-y-1 border-b border-border py-2 last:border-b-0"
                >
                  <span className="text-right text-xs text-muted-foreground tabular-nums">
                    {index + 1}
                  </span>
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p id={`metric-${entry.id}`} className="text-sm font-medium">
                      {entry.label_override || entry.metric_query_name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {entry.metric_query_slug}
                    </p>
                    {availabilityIds.has(entry.metric_query_id) && (
                      <p className="text-xs text-muted-foreground">
                        {t(entry.id === activeAvailabilityId ? "observability.set.availabilityActive" : "observability.set.availabilityMetric")}
                      </p>
                    )}
                  </div>
                  <div className="col-span-full flex min-w-0 flex-col gap-x-4 gap-y-1 @[32rem]:flex-row @[32rem]:flex-wrap @[32rem]:items-center @[62rem]:col-span-4 @[62rem]:grid @[62rem]:grid-cols-subgrid">
                    <SwitchRow label={t("observability.set.inspector")} checked={entry.show_in_inspector} disabled={busy}
                      onCheckedChange={show_in_inspector => changeVisibility(entry, { show_in_inspector })} />
                    <SwitchRow label={t("observability.set.list")} checked={entry.show_in_list} disabled={busy}
                      onCheckedChange={show_in_list => changeVisibility(entry, { show_in_list })} />
                    {entry.show_in_list && (
                    <FormSelect
                      value={entry.list_render || "auto"}
                      disabled={busy}
                      onValueChange={(v) =>
                        !busy && patchItemMutation.mutate({ entry, patch: { list_render: v } })
                      }
                      options={(["auto", "dot", "value", "boolean", "gauge"] as const).map(
                        (type) => ({
                          value: type,
                          label: t(`observability.metric.listRenderTypes.${type}`, {
                            defaultValue: type,
                          }),
                        }),
                      )}
                      aria-label={t("observability.metric.listRender")}
                      className="max-w-full @[62rem]:w-full"
                      triggerClassName="w-[min(8rem,100%)]"
                    />
                    )}
                    <div className="min-w-0 @[62rem]:col-start-4">
                      <SwitchRow label={t("observability.set.hover")} checked={entry.show_in_hover} disabled={busy}
                        onCheckedChange={show_in_hover => changeVisibility(entry, { show_in_hover })} />
                    </div>
                  </div>
                  <div className="col-span-full flex min-w-0 flex-wrap items-center gap-2 @[62rem]:col-span-1">
                    <ReorderControls index={index} total={items.length} disabled={busy} descriptionId={`metric-${entry.id}`}
                      up={t("observability.set.moveUp")} down={t("observability.set.moveDown")}
                      onMove={delta => void moveItem(entry, delta)} />
                    <Hint content={t("delete")}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="ml-auto text-muted-foreground hover:text-destructive"
                        aria-label={`${t("delete")}: ${entry.label_override || entry.metric_query_name}`}
                        disabled={busy}
                        onClick={() => { if (!busy) removeItemMutation.mutate(entry.id); }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </Hint>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex min-w-0 flex-wrap items-end gap-2 pt-1">
              <FormField
                htmlFor="metric-set-add-query"
                className="flex-1 basis-52"
                label={t("observability.set.addMetric", { defaultValue: "Add a metric query" })}
              >
                <EntitySelect
                  id="metric-set-add-query"
                  value={addQueryId}
                  disabled={busy}
                  onValueChange={(value) => { if (!busy) setAddQueryId(value); }}
                  placeholder={
                    queriesQuery.isPending
                      ? t("loading", { defaultValue: "Loading…" })
                      : t("observability.set.pickMetric", { defaultValue: "Pick a metric…" })
                  }
                  searchPlaceholder={t("search")}
                  items={availableQueries.map((q) => ({
                    id: q.id,
                    label: q.name,
                    searchText: q.slug,
                  }))}
                />
              </FormField>
              <Button
                type="button"
                variant="outline"
                className="gap-1.5"
                disabled={!addQueryId || busy}
                onClick={() => { if (!busy) addItemMutation.mutate(addQueryId); }}
              >
                {addItemMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                {t("add", { defaultValue: "Add", count: 1 })}
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("observability.set.createFirst", {
              defaultValue: "Create the set first, then add metrics to it.",
            })}
          </p>
        )}
      </fieldset>
    </EntityEditorPage>
  );
};

/**
 * Routed create/edit page for a metric set: `/observability/sets/new` and
 * `/observability/sets/:id/edit`.
 */
const MetricSetEditor = () => {
  const { id } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Create needs no collection read: the form starts empty and only the submit
  // route decides availability. Edit still resolves its record through the
  // actual backend list read.
  const query = useQuery({
    queryKey: METRIC_SETS_KEY,
    queryFn: () => listMetricSets(),
    enabled: !!id,
  });
  const item = query.data?.items.find(candidate => candidate.id === id) ?? null;
  if (id && (query.isPending || query.isError || !item)) {
    const denied = query.isError && query.error instanceof ApiError && query.error.status === 403;
    return <EntityEditorPage scope="routed"
      title={t(id ? "observability.set.editTitle" : "observability.set.createTitle")}
      onBack={() => { void navigate(observabilityListHref(METRIC_SETS_VIEW)); }}
      backLabel={t("back")} cancelLabel={t("cancel")}>
      <PageState kind={query.isPending ? "loading" : query.isError ? "error" : "empty"}
        title={denied ? t("accessDenied.title") : t(query.isPending ? "loading" : query.isError ? "observability.entityLoadFailed" : "observability.entityNotFound")}
        description={denied ? t("accessDenied.body") : undefined}
        action={query.isError && !denied ? <Button variant="outline" onClick={() => { void query.refetch(); }}>{t("retry")}</Button> : undefined} />
    </EntityEditorPage>;
  }

  return (
    <RequireCapability check={(p) => p.can(id ? "UPDATE" : "CREATE", "MONITORING", "entry")}>
      <MetricSetForm key={id ?? "new"} item={item} />
    </RequireCapability>
  );
};

export default MetricSetEditor;
