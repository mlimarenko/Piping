import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Loader2, X } from "lucide-react";
import { notify } from "@/shared/lib/notifications";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import { Button } from "@/shared/ui-primitives/button";
import { RadioGroup, RadioGroupItem } from "@/shared/ui-primitives/radio-group";
import { cn } from "@/shared/lib/utils";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SearchInput from "@/shared/ui-shared/SearchInput";
import CatalogRetry from "@/features/inventory/CatalogRetry";
import type { EntityMapping, MappingTarget, SyncDirection } from "@/shared/api/types";
import {
  effectiveOperations,
  getSourceCatalogue,
  isReadable,
  listLocalInventoryResources,
  localInventoryResourcesQueryKey,
  sourceCatalogueQueryKey,
  type SourceCatalogue,
  type SourceCatalogueResource,
  type SourceOperation,
} from "@/features/inventory/sync-mapping-api";

interface AddEntityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  providerId: string;
  target: MappingTarget;
  /** Mapping direction the capability is evaluated for; a pull read never needs a remote write. */
  direction: SyncDirection;
  onAdded: (em: EntityMapping) => boolean;
}

const OPERATION_LABEL_KEY: Record<SourceOperation, string> = {
  read_one: "sync.mapping.operationReadOne",
  read_page: "sync.mapping.operationReadPage",
  create: "sync.mapping.operationCreate",
  update: "sync.mapping.operationUpdate",
  delete: "sync.mapping.operationDelete",
};

type CatalogueState = "loading" | "refreshing" | "error" | "ready";

/**
 * Adds an entity mapping.
 *
 * Source entities come from the **provider's own source catalogue**
 * (`/providers/{id}/source-catalogue`), which is the only owner of what the
 * provider declares and of the effective capability the server granted for the
 * requested direction. The native `local_inventory` catalogue is read only for
 * the target model list and, when it declares one, the source→target hint;
 * it is never presented as the source of source entities.
 *
 * A remote provider target has no target catalogue, so the affordance is
 * disabled rather than faked.
 */
const AddEntityDialog = ({
  open,
  onOpenChange,
  onCloseAutoFocus,
  providerId,
  target,
  direction,
  onAdded,
}: AddEntityDialogProps) => {
  const { t } = useTranslation();
  const { can, scopeKey } = usePermissions();
  const canReadNativeCatalogue = can("READ", "INVENTORY", "entry");
  const isLocalInventory = target.kind === "local_inventory";
  const [sourceEntity, setSourceEntity] = useState("");
  const [targetEntity, setTargetEntity] = useState("");
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const sourceQuery = useQuery({
    queryKey: sourceCatalogueQueryKey(providerId, direction, scopeKey),
    queryFn: () => getSourceCatalogue(providerId, direction),
    enabled: open && isLocalInventory && Boolean(providerId),
  });

  const targetCatalogueQuery = useQuery({
    queryKey: localInventoryResourcesQueryKey(scopeKey),
    queryFn: () => listLocalInventoryResources(),
    enabled: open && isLocalInventory && canReadNativeCatalogue,
  });

  // A retained cache entry after a failed or in-flight refetch is not a current
  // answer: neither the grant nor the target model list may be presented as one.
  const sourceState: CatalogueState = sourceQuery.isPending
    ? "loading"
    : sourceQuery.isError
      ? "error"
      : sourceQuery.fetchStatus !== "idle"
        ? "refreshing"
        : "ready";
  const targetState: CatalogueState = !canReadNativeCatalogue || targetCatalogueQuery.isError
    ? "error"
    : targetCatalogueQuery.isPending
      ? "loading"
      : targetCatalogueQuery.fetchStatus !== "idle"
        ? "refreshing"
        : "ready";

  const catalogue = sourceState === "ready" ? sourceQuery.data ?? null : null;
  const targetModels = useMemo(() => {
    if (targetState !== "ready") return [];
    const resources = targetCatalogueQuery.data?.resources ?? [];
    const seen = new Set<string>();
    const models: string[] = [];
    for (const resource of resources) {
      if (seen.has(resource.targetEntity)) continue;
      seen.add(resource.targetEntity);
      models.push(resource.targetEntity);
    }
    return models;
  }, [targetState, targetCatalogueQuery.data]);

  const nativeHint = (entity: string): string =>
    targetState !== "ready"
      ? ""
      : (targetCatalogueQuery.data?.resources ?? []).find(
          (resource) => resource.sourceEntity === entity,
        )?.targetEntity ?? "";

  const filtered = useMemo(() => {
    const resources = catalogue?.resources ?? [];
    const needle = search.trim().toLowerCase();
    if (!needle) return resources;
    return resources.filter((resource) => resource.entity.toLowerCase().includes(needle));
  }, [catalogue, search]);

  const selectedResource =
    catalogue?.resources.find((resource) => resource.entity === sourceEntity) ?? null;
  const selectedReadable = !!selectedResource && catalogue !== null && isReadable(catalogue, sourceEntity);
  // One guard for both the disabled state and the add handler: the source grant
  // must be current, and the chosen model must exist in the current metadata.
  const targetModelCurrent = targetState === "ready" && targetModels.includes(targetEntity);
  const targetModelMissing = targetState === "ready" && targetEntity.length > 0 && !targetModelCurrent;
  const addBlocked =
    !sourceEntity ||
    !targetEntity ||
    !selectedReadable ||
    sourceState !== "ready" ||
    !targetModelCurrent;

  const reset = () => {
    setSourceEntity("");
    setTargetEntity("");
    setSearch("");
  };

  const handleSelect = (entity: string) => {
    if (entity === sourceEntity) return;
    setSourceEntity(entity);
    setTargetEntity(nativeHint(entity));
  };

  const clearSelection = () => {
    setSourceEntity("");
    setTargetEntity("");
    searchRef.current?.focus();
  };

  const handleAdd = () => {
    if (addBlocked) return;
    const em: EntityMapping = {
      id: `em-${Date.now()}`,
      source_entity: sourceEntity,
      target_entity: targetEntity,
      enabled: true,
      field_mappings: [],
    };
    if (!onAdded(em)) return;
    notify("success", t("sync.mapping.entityAdded", "Entity {{entity}} added.", {
      entity: em.source_entity,
    }));
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
    >
      <DialogContent className="max-w-md surface border-border" onCloseAutoFocus={onCloseAutoFocus} description={t("sync.mapping.addEntityDialogDescription", "Map a source entity to a Piping resource type.")}>
        <DialogHeader>
          <DialogTitle className="text-sm">
            {t("sync.mapping.addEntityDialogTitle", "Add entity mapping")}
          </DialogTitle>
        </DialogHeader>

        {!isLocalInventory ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              "sync.mapping.localTargetRequired",
              "Entity mapping is available only for the local inventory target.",
            )}
          </p>
        ) : (
          <div className="space-y-3">
            <FormField
              label={t("sync.mapping.sourceEntityLabel", "Source entity")}
              htmlFor="sync-mapping-entity-search"
              required
              labelClassName="text-xs font-medium text-muted-foreground"
            >
              <FormFieldControl>
                <SearchInput
                  ref={searchRef}
                  id="sync-mapping-entity-search"
                  containerClassName="sm:w-full"
                  placeholder={t("sync.mapping.searchEntityPlaceholder")}
                  value={search}
                  onValueChange={setSearch}
                  clearLabel={t("sync.mapping.clearEntitySearch", "Clear entity search")}
                />
              </FormFieldControl>
              <SourceEntityCatalog
                query={sourceQuery}
                state={sourceState}
                catalogue={catalogue}
                filtered={filtered}
                selected={sourceEntity}
                onSelect={handleSelect}
              />
              <CatalogRetry catalogue={sourceQuery} controlId="sync-mapping-entity-search" label={t("sync.mapping.sourceEntityLabel")} />
            </FormField>

            {selectedResource && catalogue && (
              <SelectedSourceSummary
                resource={selectedResource}
                catalogue={catalogue}
                filteredOut={!filtered.includes(selectedResource)}
                onClear={clearSelection}
              />
            )}

            {targetState === "error" ? (
              <p id="sync-mapping-target-entity" role="alert" className="text-sm text-status-negative">
                {t("sync.mapping.catalogLoadFailed")}
              </p>
            ) : targetState === "ready" && !targetModels.length ? (
              <p id="sync-mapping-target-entity" tabIndex={-1} role="status" className="text-sm text-muted-foreground">{t("sync.mapping.targetModelsEmpty")}</p>
            ) : (
              <FormSelect
                id="sync-mapping-target-entity"
                label={t("sync.mapping.targetEntityLabel")}
                required
                value={targetModelCurrent ? targetEntity : ""}
                onValueChange={setTargetEntity}
                disabled={targetModels.length === 0 || targetCatalogueQuery.isPending}
                placeholder={t(targetState === "ready" ? "sync.mapping.targetModelPlaceholder" : "loading")}
                labelClassName="text-xs font-medium text-muted-foreground"
                help={t("sync.mapping.targetModelHelp")}
                error={targetModelMissing ? t("sync.mapping.targetModelUnavailable") : undefined}
                options={targetModels.map((model) => ({ value: model, label: model }))}
              />
            )}
            {canReadNativeCatalogue && <CatalogRetry catalogue={targetCatalogueQuery} controlId="sync-mapping-target-entity" label={t("sync.mapping.targetEntityLabel")} />}
          </div>
        )}

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            className="h-9 text-sm"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            {t("cancel")}
          </Button>
          {isLocalInventory && (
            <Button
              size="sm"
              className="h-9 text-sm"
              disabled={addBlocked}
              onClick={handleAdd}
            >
              {t("add")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/**
 * The provider's declared source resources with the server-decided capability.
 * Pending, forbidden, failed, empty and filtered states are all shown as text;
 * none of them falls back to another catalogue.
 */
const SourceEntityCatalog = ({
  query,
  state,
  catalogue,
  filtered,
  selected,
  onSelect,
}: {
  query: { error: unknown };
  state: CatalogueState;
  catalogue: SourceCatalogue | null;
  filtered: SourceCatalogueResource[];
  selected: string;
  onSelect: (entity: string) => void;
}) => {
  const { t } = useTranslation();
  if (state === "loading" || state === "refreshing") {
    return (
      <p role="status" className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
        {state === "loading"
          ? t("sync.mapping.sourceCatalogueLoading", "Loading the provider's source catalogue…")
          : t(
              "sync.mapping.sourceCatalogueRefreshing",
              "Re-evaluating the provider's source catalogue…",
            )}
      </p>
    );
  }
  if (state === "error" || !catalogue) {
    const forbidden = query.error instanceof ApiError && query.error.status === 403;
    return (
      <p role="alert" className="text-sm text-status-negative">
        {t(forbidden ? "sync.mapping.sourceCatalogueForbidden" : "sync.mapping.sourceCatalogueLoadFailed")}
      </p>
    );
  }
  if (catalogue.resources.length === 0) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t(
          "sync.mapping.sourceCatalogueEmpty",
          "The provider declared no source resources (coverage: {{coverage}}).",
          { coverage: t(`inventory.sync.sourceCoverage.${catalogue.coverage}`) },
        )}
      </p>
    );
  }
  if (!filtered.length) {
    return <p role="status" className="text-sm text-muted-foreground">{t("sync.mapping.noEntityTypesFound")}</p>;
  }
  return (
    <RadioGroup aria-label={t("sync.mapping.sourceEntityLabel")} value={selected} onValueChange={onSelect}
      className="max-h-48 gap-0 overflow-y-auto rounded-md bg-background">
      {filtered.map(({ entity }) => {
        const readable = isReadable(catalogue, entity);
        return (
          <label key={entity} className={cn(
            "flex min-h-9 min-w-0 items-center gap-2 px-3 py-2 text-sm pointer-coarse:min-h-[44px]",
            readable ? "cursor-pointer hover:bg-muted" : "text-muted-foreground",
            selected === entity && "bg-accent",
          )}>
            <RadioGroupItem value={entity} disabled={!readable} className="shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono">{entity}</span>
              {!readable && <span className="block text-xs">{t("sync.mapping.sourceEntityNoRead")}</span>}
            </span>
          </label>
        );
      })}
    </RadioGroup>
  );
};

/** The explicit selection, kept visible when the active filter hides its list row. */
const SelectedSourceSummary = ({
  resource,
  catalogue,
  filteredOut,
  onClear,
}: {
  resource: SourceCatalogueResource;
  catalogue: SourceCatalogue;
  filteredOut: boolean;
  onClear: () => void;
}) => {
  const { t } = useTranslation();
  const operations = effectiveOperations(catalogue, resource.entity);
  const operationList = operations.length > 0
    ? operations.map((operation) => t(OPERATION_LABEL_KEY[operation])).join(", ")
    : t("sync.mapping.sourceEffectiveOperationsNone", "none");
  return (
    <div className="flex min-w-0 items-start gap-2 text-xs text-muted-foreground">
      <div className="min-w-0 flex-1 space-y-0.5 [overflow-wrap:anywhere]">
        {filteredOut && <p role="status" className="text-foreground">
          <span>{t("sync.mapping.selectedSourceEntity")}</span>{" "}<span className="font-mono">{resource.entity}</span>
        </p>}
        <p>{t("sync.mapping.sourceEffectiveOperations", { operations: operationList })}</p>
        <p>
          {t("sync.mapping.sourceCoverage", { coverage: t(`inventory.sync.sourceCoverage.${catalogue.coverage}`) })}{" "}
          {t("sync.mapping.fieldCount", { count: resource.fields.length })}
        </p>
        {resource.unmappedOperations.length > 0 && (
          <p>{t("sync.mapping.sourceUnmappedOperations", { operations: resource.unmappedOperations.join(", ") })}</p>
        )}
        {catalogue.ruleApplied && <p>{t("sync.mapping.sourceRuleApplied")}</p>}
      </div>
      <Button type="button" variant="ghost" size="icon-sm" className="shrink-0"
        aria-label={t("sync.mapping.clearSourceSelection")} onClick={onClear}>
        <X className="size-4" aria-hidden />
      </Button>
    </div>
  );
};

export default AddEntityDialog;
