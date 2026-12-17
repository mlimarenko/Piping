import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ChevronRight,
  GitBranch,
  Layers,
  ListTree,
  Loader2,
  Network,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  createResource,
  listIpAddressesForPrefix,
  listIpRangesForPrefix,
  listPrefixTree,
  prefixOccupancy,
  previewNextAvailablePrefix,
  type PrefixOccupancy,
  type PrefixTreeNode,
} from "@/features/inventory/api";
import { inventoryResourceOptions, inventoryResourceOptionsQuery } from "@/features/inventory/resourceOptions";
import { inventoryResourceStatusLabel, inventoryResourceStatusTone } from "@/features/inventory/resourceStatus";
import type { InventoryEntityKey, Resource } from "@/shared/api/types";
import { usePermissions } from "@/shared/auth/permissionsContext";
import EntityCreateEditor from "@/shared/forms/EntityCreateEditor";
import type { EntityPickerOption } from "@/shared/forms/EntityPicker";
import type { EntityFormValues } from "@/shared/forms/entityForm";
import { relatedEntitiesForEntity } from "@/shared/forms/entityRelatedEntities";
import { IPAM_WORKSPACE_PREFIXES_TABLE_CONFIG } from "./ipamWorkspaceTableConfig";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { TreeRowGuides } from "@/shared/ui-shared/TreeRowGuides";
import { TREE_DISCLOSURE_CLASS, treeRowPaths, treeRowStyle } from "@/shared/ui-shared/treeRowGeometry";
import EmptyState from "@/shared/ui-shared/EmptyState";
import { PageActions } from "@/shared/ui-shared/PageChrome";
import StatusChip from "@/shared/ui-shared/StatusChip";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FilterSelect from "@/shared/ui-shared/FilterSelect";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import { Skeleton } from "@/shared/ui-primitives/skeleton";
import { notify } from "@/shared/lib/notifications";
import { cn } from "@/shared/lib/utils";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";

type WorkspaceTab = "prefixes" | "ip-addresses" | "ip-ranges";
type MobilePane = "browse" | "list" | "inspect";

const ALL_STATUSES = "__all_statuses__";
const ALL_FAMILIES = "__all_families__";
const TREE_LIMIT = 300;
const DEFAULT_WORKSPACE_PAGE_SIZE = 50;
const WORKSPACE_PAGE_SIZE_OPTIONS = [25, 50, 100, 250] as const;
const EMPTY_PREFIX_TREE_NODES: PrefixTreeNode[] = [];
const EMPTY_RESOURCE_ROWS: Resource[] = [];
const PREFIX_ENTITY: InventoryEntityKey = "Prefixes";

function sameEntityList(a: InventoryEntityKey[], b: InventoryEntityKey[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function nodeOccupancy(node: PrefixTreeNode): PrefixOccupancy {
  return prefixOccupancy({
    utilized: node.utilized_addresses,
    usable: node.usable_addresses,
    percent: node.utilization_percent,
  });
}

function utilizationLabel(node: PrefixTreeNode, notCalculated: string): string {
  const { percent } = nodeOccupancy(node);
  if (percent === null) {
    return notCalculated;
  }
  return `${percent.toFixed(1)}%`;
}

function utilizationTone(node: PrefixTreeNode): {
  barClassName: string;
  chipClassName: string;
  dotClassName: string;
} {
  const { percent } = nodeOccupancy(node);
  if (node.mark_utilized) {
    return {
      barClassName: "bg-status-negative",
      chipClassName: "text-status-negative",
      dotClassName: "bg-status-negative",
    };
  }
  if (percent === null) {
    return {
      barClassName: "bg-muted-foreground/40",
      chipClassName: "text-muted-foreground",
      dotClassName: "bg-muted-foreground/50",
    };
  }
  if (percent >= 90) {
    return {
      barClassName: "bg-status-negative",
      chipClassName: "text-status-negative",
      dotClassName: "bg-status-negative",
    };
  }
  if (percent >= 70) {
    return {
      barClassName: "bg-status-warning",
      chipClassName: "text-status-warning",
      dotClassName: "bg-status-warning",
    };
  }
  if (percent > 0) {
    return {
      barClassName: "bg-status-positive",
      chipClassName: "text-status-positive",
      dotClassName: "bg-status-positive",
    };
  }
  return {
    barClassName: "bg-muted-foreground/40",
    chipClassName: "text-muted-foreground",
    dotClassName: "bg-muted-foreground/50",
  };
}

function PrefixPlanning({ node, onCreate }: Readonly<{
  node: PrefixTreeNode;
  onCreate?: (prefix: string) => void;
}>) {
  const { t } = useTranslation();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const min = Number(node.prefix.split("/")[1]) + 1;
  const [length, setLength] = useState(String(min));
  const [requested, setRequested] = useState(false);
  const valid = /^\d+$/.test(length) && Number(length) >= min && Number(length) <= 32;
  const preview = useQuery({
    queryKey: ["inventory", "ipam-workspace", "planning-preview", node.id, length],
    enabled: false,
    retry: false,
    queryFn: async () => {
      const data = await previewNextAvailablePrefix(node.id, Number(length));
      if (data.parent_id !== node.id || data.parent_prefix !== node.prefix || data.requested_prefix_length !== Number(length)
        || (data.status === "available" && (!data.candidate_prefix?.endsWith(`/${Number(length)}`) || data.conflicts.length))) {
        throw new Error("Inconsistent prefix preview");
      }
      return data;
    },
  });
  const result = requested && !preview.isFetching && preview.isSuccess ? preview.data : null;
  const failed = requested && preview.isError;
  useLayoutEffect(() => {
    if ((result || failed || !valid) && form.current?.contains(document.activeElement)) {
      form.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [result, failed, valid]);
  if (node.family === 6 || min > 32) {
    return <p className="text-sm text-muted-foreground">{t(node.family === 6
      ? "inventory.ipamWorkspace.planning.reason.ipv6_prefix_planning_not_calculated"
      : "inventory.ipamWorkspace.planning.noChildren")}</p>;
  }
  const candidate = result?.status === "available" ? result.candidate_prefix : null;
  return <form ref={form} className="grid min-w-0 scroll-my-2 grid-cols-1 gap-2" onSubmit={event => {
    event.preventDefault();
    if (!valid || preview.isFetching) return;
    setRequested(true);
    void preview.refetch();
  }}>
    <label htmlFor={id} className="text-sm font-medium">{t("inventory.ipamWorkspace.planning.prefixLength")}</label>
    <div className="flex flex-wrap gap-2">
      <Input id={id} type="number" min={min} max={32} required value={length}
        aria-invalid={!valid} aria-describedby={valid ? undefined : `${id}-error`}
        onChange={event => { setRequested(false); setLength(event.target.value); }}
        className="min-w-[84px] flex-1" />
      <Button type="submit" variant="outline" size="sm" className="min-h-9" aria-disabled={preview.isFetching} disabled={!valid} aria-busy={preview.isFetching}>
        {t(preview.isFetching ? "loading" : failed ? "retry" : "inventory.ipamWorkspace.planning.preview")}
      </Button>
    </div>
    {!valid && <p id={`${id}-error`} className="text-sm text-destructive">{t("inventory.ipamWorkspace.planning.lengthRange", { min })}</p>}
    {failed && <p role="alert" className="text-sm text-destructive">{t("inventory.ipamWorkspace.planning.failed")}</p>}
    {result && <output className="text-sm font-medium">
      {candidate ?? t(`inventory.ipamWorkspace.planning.status.${result.status}`, { defaultValue: t("inventory.ipamWorkspace.planning.failed") })}
      {!candidate && result.reason && <span className="mt-1 block font-normal text-muted-foreground">
        {t(`inventory.ipamWorkspace.planning.reason.${result.reason}`, { defaultValue: "" })}
      </span>}
    </output>}
    {candidate && onCreate && <Button type="button" variant="outline" onClick={() => onCreate(candidate)}>
      {t("inventory.ipamWorkspace.planning.createCandidate")}
    </Button>}
  </form>;
}

function prefixCreateInitialValues(
  selectedNode: PrefixTreeNode | null,
  candidatePrefix?: string,
): Partial<EntityFormValues> {
  const values: Partial<EntityFormValues> = { status: "active" };
  if (candidatePrefix) values.prefix = candidatePrefix;
  if (selectedNode?.site_id) values.siteId = selectedNode.site_id;
  if (selectedNode?.vrf_id) values.vrfId = selectedNode.vrf_id;
  if (selectedNode?.tenant_id) values.tenantId = selectedNode.tenant_id;
  return values;
}

const IpamWorkspace = () => {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const queryClient = useQueryClient();
  const canCreatePrefix = can("CREATE", "INVENTORY");
  const [search, setSearch] = useState("");
  const [rootPrefix, setRootPrefix] = useState("");
  const [family, setFamily] = useState<"all" | "4" | "6">("all");
  const [status, setStatus] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("prefixes");
  const [mobilePane, setMobilePane] = useState<MobilePane>("browse");
  const selectionSource = useRef<HTMLElement | null>(null);
  const inspectorTitle = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const source = selectionSource.current;
    if (!source) return;
    selectionSource.current = null;
    if (!source.isConnected || source.getClientRects().length === 0) inspectorTitle.current?.focus();
  }, [mobilePane, selectedId]);
  const [ipAddressPage, setIpAddressPage] = useState(0);
  const [ipAddressPageSize, setIpAddressPageSize] = useState(DEFAULT_WORKSPACE_PAGE_SIZE);
  const [ipRangePage, setIpRangePage] = useState(0);
  const [ipRangePageSize, setIpRangePageSize] = useState(DEFAULT_WORKSPACE_PAGE_SIZE);
  const searchInput = useRef<HTMLInputElement>(null);
  const filtered = !!search || !!rootPrefix || status !== "all" || family !== "all";
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createInitialValues, setCreateInitialValues] = useState<Partial<EntityFormValues>>({});
  const [createRelatedEntities, setCreateRelatedEntities] = useState<InventoryEntityKey[]>(() =>
    relatedEntitiesForEntity(PREFIX_ENTITY),
  );

  // Both free-text filters are debounced: they used to sit directly in the
  // query key, so every keystroke was a request. The sibling inventory screen
  // already debounced; these two were simply missed.
  const debouncedSearch = useDebouncedValue(search);
  const debouncedRootPrefix = useDebouncedValue(rootPrefix);

  const treeQuery = useQuery({
    queryKey: [
      "inventory",
      "ipam-workspace",
      "prefix-tree",
      debouncedSearch,
      debouncedRootPrefix,
      family,
      status,
    ],
    queryFn: () =>
      listPrefixTree({
        search: debouncedSearch.trim() || undefined,
        root_prefix: debouncedRootPrefix.trim() || undefined,
        family: family === "all" ? undefined : Number(family) === 4 ? 4 : 6,
        status: status === "all" ? undefined : status,
        limit: TREE_LIMIT,
      }),
  });

  const nodes = treeQuery.data?.nodes ?? EMPTY_PREFIX_TREE_NODES;
  const explicitSelectedNode = selectedId ? nodes.find((node) => node.id === selectedId) ?? null : null;
  const selectedNode = explicitSelectedNode ?? (selectedId === null ? nodes[0] ?? null : null);
  const selectionOutsideFilter = treeQuery.isSuccess && selectedId !== null && !explicitSelectedNode;
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const visibleNodes = useMemo(
    () =>
      nodes.filter((node) => {
        let parentId = node.parent_id;
        const visited = new Set<string>();
        while (parentId) {
          const parent = nodeById.get(parentId);
          if (!parent || visited.has(parent.id)) return true;
          if (collapsedIds.has(parent.id)) return false;
          visited.add(parent.id);
          parentId = parent.parent_id;
        }
        return true;
      }),
    [collapsedIds, nodeById, nodes],
  );
  const rowPaths = useMemo(() => treeRowPaths(visibleNodes.map((node) => node.depth)), [visibleNodes]);

  const childPrefixes = useMemo(() => {
    if (!selectedNode) return nodes.filter((node) => !node.parent_id);
    return nodes.filter((node) => node.parent_id === selectedNode.id);
  }, [nodes, selectedNode]);

  const ipAddressesQuery = useQuery({
    queryKey: [
      "inventory",
      "ipam-workspace",
      "ip-addresses",
      selectedNode?.id,
      selectedNode?.prefix,
      selectedNode?.vrf_id,
      ipAddressPage,
      ipAddressPageSize,
    ],
    enabled: workspaceTab === "ip-addresses" && selectedNode !== null,
    queryFn: () => {
      if (!selectedNode) throw new Error("missing selected prefix");
      return listIpAddressesForPrefix(selectedNode.prefix, {
        limit: ipAddressPageSize,
        offset: ipAddressPage * ipAddressPageSize,
        vrfId: selectedNode.vrf_id,
      });
    },
  });

  const ipRangesQuery = useQuery({
    queryKey: [
      "inventory",
      "ipam-workspace",
      "ip-ranges",
      selectedNode?.id,
      selectedNode?.prefix,
      selectedNode?.vrf_id,
      ipRangePage,
      ipRangePageSize,
    ],
    enabled: workspaceTab === "ip-ranges" && selectedNode !== null,
    queryFn: () => {
      if (!selectedNode) throw new Error("missing selected prefix");
      return listIpRangesForPrefix(selectedNode.prefix, {
        limit: ipRangePageSize,
        offset: ipRangePage * ipRangePageSize,
        vrfId: selectedNode.vrf_id,
      });
    },
  });

  const ipAddresses = ipAddressesQuery.data?.items ?? EMPTY_RESOURCE_ROWS;
  const ipRanges = ipRangesQuery.data?.items ?? EMPTY_RESOURCE_ROWS;

  const createOptionQueries = useQueries({
    queries: createRelatedEntities.map((entity) => ({
      ...inventoryResourceOptionsQuery(entity),
      enabled: createDialogOpen,
    })),
  });

  const createOptionsByEntity = useMemo(() => {
    const map: Partial<Record<InventoryEntityKey, Resource[]>> = {};
    createRelatedEntities.forEach((entity, idx) => {
      map[entity] = createOptionQueries[idx]?.data?.items ?? [];
    });
    return map;
  }, [createOptionQueries, createRelatedEntities]);

  const createOptionStateByEntity = useMemo(() => {
    const map = new Map<InventoryEntityKey, { isPending: boolean }>();
    createRelatedEntities.forEach((entity, idx) => {
      map.set(entity, { isPending: createOptionQueries[idx]?.isPending ?? false });
    });
    return map;
  }, [createOptionQueries, createRelatedEntities]);

  const loadCreateOptions = useCallback(
    (entity: InventoryEntityKey): EntityPickerOption[] =>
      inventoryResourceOptions(entity, createOptionsByEntity[entity] ?? []),
    [createOptionsByEntity],
  );

  const isCreateOptionsLoading = useCallback(
    (entity: InventoryEntityKey): boolean =>
      createDialogOpen && (createOptionStateByEntity.get(entity)?.isPending ?? false),
    [createDialogOpen, createOptionStateByEntity],
  );

  const handleVisibleCreateRelatedEntitiesChange = useCallback((entities: InventoryEntityKey[]) => {
    setCreateRelatedEntities((current) => (sameEntityList(current, entities) ? current : entities));
  }, []);

  const prefixColumns = useMemo<Column<PrefixTreeNode>[]>(
    () => [
      {
        key: "prefix",
        label: t("inventory.ipamWorkspace.columns.prefix"),
        render: (node) => (
          <div className="min-w-[10rem]">
            <div className="whitespace-normal font-medium [overflow-wrap:anywhere]">{node.prefix}</div>
            <div className="whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
              {node.vrf_name ?? t("inventory.ipamWorkspace.labels.globalVrf")}
            </div>
          </div>
        ),
      },
      {
        key: "status",
        label: t("status"),
        render: (node) => <StatusChip status={inventoryResourceStatusTone(node.status)} label={inventoryResourceStatusLabel(t, node.status)} />,
      },
      {
        key: "scope",
        label: t("inventory.ipamWorkspace.columns.scope"),
        render: (node) => (
          <span className="block min-w-28 max-w-52 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {[node.site_name, node.tenant_name].filter(Boolean).join(" / ") ||
              t("inventory.ipamWorkspace.labels.unscoped")}
          </span>
        ),
      },
      {
        key: "utilization",
        label: t("inventory.ipamWorkspace.columns.utilization"),
        // Derived from occupancy the table does not carry as a sortable field;
        // sorting the raw row would compare undefined for every node.
        sortable: false,
        render: (node) => {
          const { percent } = nodeOccupancy(node);
          const tone = utilizationTone(node);
          const label = utilizationLabel(node, t("inventory.ipamWorkspace.labels.notCalculated"));
          return (
            <div className="min-w-28">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
                <span className={cn("tabular-nums", tone.chipClassName)}>{label}</span>
                {node.mark_utilized ? (
                  <span className="min-w-0 whitespace-normal text-xs text-status-negative">
                    {t("inventory.ipamWorkspace.labels.markUtilized")}
                  </span>
                ) : null}
              </div>
              {percent !== null ? (
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn("h-full rounded-full", tone.barClassName)}
                    role="progressbar"
                    aria-label={t("inventory.ipamWorkspace.tree.utilizationBarLabel", { prefix: node.prefix })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              ) : null}
            </div>
          );
        },
      },
      {
        key: "children",
        label: t("inventory.ipamWorkspace.columns.children"),
        render: (node) => <span className="text-xs tabular-nums">{node.child_count}</span>,
      },
    ],
    [t],
  );

  const ipAddressColumns = useMemo<Column<Resource>[]>(
    () => [
      {
        key: "address",
        label: t("inventory.ipamWorkspace.ipAddresses.columns.address"),
        render: (row) => (
          <div className="min-w-0">
            <div className="whitespace-normal [overflow-wrap:anywhere] font-medium">{row.prefix ?? row.name}</div>
            {row.dnsName ? (
              <div className="whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">{row.dnsName}</div>
            ) : null}
          </div>
        ),
      },
      {
        key: "status",
        label: t("status"),
        render: (row) =>
          row.status ? <StatusChip status={inventoryResourceStatusTone(row.status)} label={inventoryResourceStatusLabel(t, row.status)} /> : null,
      },
      {
        key: "assignment",
        label: t("inventory.ipamWorkspace.ipAddresses.columns.assignment"),
        render: (row) => (
          <span className="block max-w-48 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {row.assignedObject?.label ?? row.assignedObject?.objectId ?? t("inventory.ipamWorkspace.labels.unassigned")}
          </span>
        ),
      },
      {
        key: "role",
        label: t("inventory.ipamWorkspace.ipAddresses.columns.role"),
        render: (row) => (
          <span className="block max-w-40 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {row.ipamRole || t("inventory.ipamWorkspace.labels.none")}
          </span>
        ),
      },
      {
        key: "vrf",
        label: t("inventory.ipamWorkspace.ipAddresses.columns.vrf"),
        render: (row) => (
          <span className="block max-w-40 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {row.vrfName ?? t("inventory.ipamWorkspace.labels.globalVrf")}
          </span>
        ),
      },
    ],
    [t],
  );

  const ipRangeColumns = useMemo<Column<Resource>[]>(
    () => [
      {
        key: "range",
        label: t("inventory.ipamWorkspace.ipRanges.columns.range"),
        render: (row) => (
          <div className="min-w-0">
            <div className="whitespace-normal [overflow-wrap:anywhere] font-medium">
              {row.startAddress} - {row.endAddress}
            </div>
            {row.description ? (
              <div className="whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">{row.description}</div>
            ) : null}
          </div>
        ),
      },
      {
        key: "status",
        label: t("status"),
        render: (row) =>
          row.status ? <StatusChip status={inventoryResourceStatusTone(row.status)} label={inventoryResourceStatusLabel(t, row.status)} /> : null,
      },
      {
        key: "size",
        label: t("inventory.ipamWorkspace.ipRanges.columns.size"),
        render: (row) => <span className="text-xs tabular-nums">{row.size ?? ""}</span>,
      },
      {
        key: "vrf",
        label: t("inventory.ipamWorkspace.ipRanges.columns.vrf"),
        render: (row) => (
          <span className="block max-w-40 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {row.vrfName ?? t("inventory.ipamWorkspace.labels.globalVrf")}
          </span>
        ),
      },
      {
        key: "tenant",
        label: t("inventory.ipamWorkspace.ipRanges.columns.tenant"),
        render: (row) => (
          <span className="block max-w-40 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
            {row.tenant ?? t("inventory.ipamWorkspace.labels.unscoped")}
          </span>
        ),
      },
    ],
    [t],
  );

  const resetScopedPages = () => {
    setIpAddressPage(0);
    setIpRangePage(0);
  };

  const resetFilters = () => {
    setSearch("");
    setRootPrefix("");
    setFamily("all");
    setStatus("all");
    resetScopedPages();
    searchInput.current?.focus();
  };

  const openCreatePrefix = (candidatePrefix?: string) => {
    setCreateInitialValues(prefixCreateInitialValues(selectedNode, candidatePrefix));
    setCreateRelatedEntities(relatedEntitiesForEntity(PREFIX_ENTITY));
    setCreateDialogOpen(true);
  };

  const createWorkspaceEntity = async (
    entity: InventoryEntityKey,
    resource: Resource,
  ): Promise<Resource | null> => {
    try {
      const { id: _omit, ...payload } = resource;
      const created = await createResource(entity, payload);
      void queryClient.invalidateQueries({ queryKey: ["inventory", "resources", entity] });
      void queryClient.invalidateQueries({ queryKey: ["inventory", "resources", entity, "count"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory", "ipam-workspace"] });
      return created;
    } catch (err) {
      notify("error", err instanceof Error ? err.message : t("unknownError"));
      return null;
    }
  };

  const handlePrefixCreated = (created: Resource) => {
    setSelectedId(created.id);
    setWorkspaceTab("prefixes");
    setMobilePane("list");
    resetScopedPages();
    notify("success", t("inventory.resources.created", { name: created.name }));
    void treeQuery.refetch();
  };

  const selectNode = (node: PrefixTreeNode) => {
    selectionSource.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ancestorIds: string[] = [];
    let parentId = node.parent_id;
    while (parentId) {
      const parent = nodeById.get(parentId);
      if (!parent) break;
      ancestorIds.push(parent.id);
      parentId = parent.parent_id;
    }
    if (ancestorIds.length > 0) {
      setCollapsedIds((current) => {
        const next = new Set(current);
        for (const id of ancestorIds) {
          next.delete(id);
        }
        return next;
      });
    }
    setSelectedId(node.id);
    setMobilePane("inspect");
    resetScopedPages();
  };

  const toggleExpanded = (node: PrefixTreeNode) => {
    if (node.child_count === 0) return;
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(node.id)) {
        next.delete(node.id);
      } else {
        next.add(node.id);
      }
      return next;
    });
  };

  const selectedOccupancy = selectedNode ? nodeOccupancy(selectedNode) : null;
  const selectedPercent = selectedOccupancy?.percent ?? null;

  return (
    <>
      <div className="@container/ipam flex min-w-0 flex-col gap-4">
        <PageActions>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {treeQuery.isSuccess && <span className="text-xs text-muted-foreground">{nodes.length < treeQuery.data.total
                ? t("inventory.ipamWorkspace.nodeCountTruncated", { shown: nodes.length, total: treeQuery.data.total })
                : t("inventory.ipamWorkspace.nodeCount", { count: treeQuery.data.total })}</span>}
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-disabled={treeQuery.isFetching}
                aria-busy={treeQuery.isFetching}
                onClick={() => { if (!treeQuery.isFetching) void treeQuery.refetch(); }}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", treeQuery.isFetching && "animate-spin")} />
                {t("refresh")}
              </Button>
              {canCreatePrefix ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => openCreatePrefix()}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("inventory.ipamWorkspace.actions.createPrefix")}
                </Button>
              ) : null}
            </div>
        </PageActions>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SearchInput
            ref={searchInput}
            value={search}
            onValueChange={(value) => {
              setSearch(value);
              resetScopedPages();
            }}
            placeholder={t("inventory.ipamWorkspace.filters.search")}
            containerClassName="basis-56 grow"
          />
        <Input
          value={rootPrefix}
          onChange={(event) => {
            setRootPrefix(event.target.value);
            resetScopedPages();
          }}
          placeholder={t("inventory.ipamWorkspace.filters.rootPrefix")}
          aria-label={t("inventory.ipamWorkspace.filters.rootPrefix")}
          className="min-w-0 basis-48 grow sm:max-w-56"
        />
        <FilterSelect compact
          value={family === "all" ? ALL_FAMILIES : family}
          onChange={(value) => {
            setFamily(value === ALL_FAMILIES ? "all" : value === "4" ? "4" : "6");
            resetScopedPages();
          }}
          label={t("inventory.ipamWorkspace.filters.allFamilies")}
          options={[
            { value: ALL_FAMILIES, label: t("inventory.ipamWorkspace.filters.allFamilies") },
            { value: "4", label: "IPv4" }, { value: "6", label: "IPv6" },
          ]}
        />
        <FilterSelect compact
          value={status === "all" ? ALL_STATUSES : status}
          onChange={(value) => {
            setStatus(value === ALL_STATUSES ? "all" : value);
            resetScopedPages();
          }}
          label={t("inventory.ipamWorkspace.filters.allStatuses")}
          options={[
            { value: ALL_STATUSES, label: t("inventory.ipamWorkspace.filters.allStatuses") },
            ...["container", "active", "reserved", "deprecated"].map((value) => ({ value, label: inventoryResourceStatusLabel(t, value) })),
          ]}
        />
        {filtered && <Button type="button" variant="ghost" size="sm" onClick={resetFilters}>
          {t("inventory.ipamWorkspace.filters.reset")}
        </Button>}
      </div>

      {/* Keep the mounted panes and their table state when switching to tabs. */}
      <Tabs value={mobilePane} onValueChange={(value) => setMobilePane(value as MobilePane)} className="contents">
        <SectionTabs aria-label={t("inventory.ipamWorkspace.navLabel")} wrapperClassName="@min-[64rem]/ipam:hidden" items={(["browse", "list", "inspect"] as const).map((pane) => ({
          value: pane, label: t(`inventory.ipamWorkspace.mobile.${pane}`),
        }))} />

      {selectionOutsideFilter ? (
        <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
          {t("inventory.ipamWorkspace.selectionOutsideFilter")}
        </div>
      ) : null}

      <div className="grid min-w-0 grid-cols-1 gap-4 @min-[64rem]/ipam:grid-cols-[16rem_minmax(0,1fr)] @min-[84rem]/ipam:grid-cols-[18rem_minmax(0,1fr)_16rem]">
        <TabsContent value="browse" forceMount tabIndex={-1} className={mobilePane === "browse" ? "contents" : "hidden @min-[64rem]/ipam:contents"}>
        <section className="@container flex min-w-0 flex-col gap-2 @min-[64rem]/ipam:row-span-2 @min-[84rem]/ipam:row-span-1">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-sm font-semibold">{t("inventory.ipamWorkspace.tree.title")}</h2>
            {treeQuery.isFetching ? <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" /> : null}
          </div>
          {treeQuery.isPending ? (
            <div className="space-y-2">
              {Array.from({ length: 8 }).map((_, index) => (
                <Skeleton key={index} className="h-9 rounded-lg" />
              ))}
            </div>
          ) : treeQuery.isError ? (
            <EmptyState
              icon={AlertTriangle}
              title={t("inventory.ipamWorkspace.errorTitle")}
              actionIcon={RefreshCw}
              actionLabel={t("retry")}
              onAction={() => treeQuery.refetch()}
            />
          ) : nodes.length === 0 ? (
            <EmptyState
              icon={ListTree}
              title={filtered ? t("inventory.ipamWorkspace.noMatchTitle") : t("inventory.ipamWorkspace.emptyTitle")}
              description={t("inventory.ipamWorkspace.emptyDescription")}
            />
          ) : (
            <div
              className="max-h-[32rem] overflow-y-auto overscroll-contain pr-1 stable-scrollbar-gutter"
              role="tree"
              aria-label={t("inventory.ipamWorkspace.tree.title")}
            >
              {visibleNodes.map((node, index) => {
                const hasChildren = node.child_count > 0;
                const expanded = !collapsedIds.has(node.id);
                const percent = nodeOccupancy(node).percent;
                const tone = utilizationTone(node);
                const label = utilizationLabel(node, t("inventory.ipamWorkspace.labels.notCalculated"));
                return (
                  <div
                    key={node.node_id}
                    role="treeitem"
                    aria-selected={selectedNode?.id === node.id}
                    aria-expanded={hasChildren ? expanded : undefined}
                    className={cn(
                      "relative flex min-h-[58px] w-full items-center rounded-md pr-[8px] py-1.5 text-left text-sm hover:bg-accent/50",
                      selectedNode?.id === node.id && "bg-accent text-accent-foreground",
                    )}
                    style={treeRowStyle(node.depth)}
                  >
                    <TreeRowGuides path={rowPaths[index] ?? []} expanded={hasChildren && expanded && (visibleNodes[index + 1]?.depth ?? -1) > node.depth} />
                    {hasChildren ? (
                      <Button variant="ghost" size="icon"
                        type="button"
                        className={cn(TREE_DISCLOSURE_CLASS, "-my-1.5 h-auto min-h-[44px] p-0 text-muted-foreground hover:bg-background hover:text-foreground focus-visible:-outline-offset-2")}
                        aria-label={t(
                          expanded
                            ? "inventory.ipamWorkspace.tree.collapse"
                            : "inventory.ipamWorkspace.tree.expand",
                          {
                            prefix: node.prefix,
                          },
                        )}
                        onClick={() => toggleExpanded(node)}
                      >
                        <ChevronRight
                          className={cn("h-3.5 w-3.5 transition-transform", expanded && "rotate-90")}
                        />
                      </Button>
                    ) : (
                      <span
                        className={TREE_DISCLOSURE_CLASS}
                        aria-hidden="true"
                      >
                        <span className={cn("h-2 w-2 rounded-full", tone.dotClassName)} />
                      </span>
                    )}
                    <Button variant="ghost" type="button" className="h-auto min-h-9 min-w-0 flex-1 flex-col items-stretch gap-1 whitespace-normal px-0 text-left" onClick={() => selectNode(node)}>
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                        <span className="min-w-0 break-all font-medium">{node.prefix}</span>
                        <span className={cn("min-w-0 break-words text-xs font-medium tabular-nums", tone.chipClassName)}>
                          {label}
                        </span>
                      </div>
                      <div className="mt-0.5 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="min-w-0 break-words">
                          {t("inventory.ipamWorkspace.tree.children", {
                            count: node.child_count,
                          })}
                        </span>
                        {node.mark_utilized ? (
                          <span className="min-w-0 break-words text-xs text-status-negative">
                            {t("inventory.ipamWorkspace.labels.markUtilized")}
                          </span>
                        ) : null}
                      </div>
                      {percent !== null ? (
                        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn("h-full rounded-full", tone.barClassName)}
                            role="progressbar"
                            aria-label={t("inventory.ipamWorkspace.tree.utilizationBarLabel", { prefix: node.prefix })}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={percent}
                            style={{ width: `${percent}%` }}
                          />
                        </div>
                      ) : null}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        </TabsContent>

        <TabsContent value="list" forceMount tabIndex={-1} className={mobilePane === "list" ? "contents" : "hidden @min-[64rem]/ipam:contents"}>
        <section className="flex min-h-0 min-w-0 flex-col">
          <Tabs value={workspaceTab} onValueChange={(value) => {
            setWorkspaceTab(value as WorkspaceTab);
            resetScopedPages();
          }} className="flex min-h-0 flex-1 flex-col">
            <SectionTabs aria-label={t("inventory.ipamWorkspace.navLabel")} wrapperClassName="mb-2 shrink-0" items={(["prefixes", "ip-addresses", "ip-ranges"] as const).map((tab) => ({
              value: tab, label: t(`inventory.ipamWorkspace.tabs.${tab}`),
            }))} />
            <TabsContent value="prefixes" tabIndex={-1} className="contents">
            <DataTable
              tableId="inventory.ipamWorkspace.prefixes"
              scrollLabel={t("inventory.ipamWorkspace.tabs.prefixes")}
              className="min-h-0 flex-1"
              columns={prefixColumns}
              data={childPrefixes}
              getRowKey={(node) => node.id}
              selectedRow={selectedNode}
              onRowClick={selectNode}
              density="compact"
              loading={treeQuery.isPending}
              error={treeQuery.isError ? treeQuery.error : undefined}
              onRetry={() => treeQuery.refetch()}
              nonHideableKeys={[...IPAM_WORKSPACE_PREFIXES_TABLE_CONFIG.sortKeys]}
              emptyState={
                <EmptyState
                  icon={GitBranch}
                  title={t("inventory.ipamWorkspace.table.emptyTitle")}
                  description={t("inventory.ipamWorkspace.table.emptyDescription")}
                />
              }
            />
            </TabsContent>
            <TabsContent value="ip-addresses" tabIndex={-1} className="contents">
            <DataTable
              scrollLabel={t("inventory.ipamWorkspace.tabs.ip-addresses")}
              className="min-h-0 flex-1"
              columns={ipAddressColumns}
              data={ipAddresses}
              getRowKey={(row) => row.id}
              density="compact"
              loading={selectedNode !== null && (ipAddressesQuery.isPending || ipAddressesQuery.isFetching)}
              error={selectedNode !== null ? ipAddressesQuery.error : null}
              onRetry={() => ipAddressesQuery.refetch()}
              pagination={{
                page: ipAddressPage,
                pageSize: ipAddressPageSize,
                total: ipAddressesQuery.data?.total ?? 0,
                pageSizeOptions: WORKSPACE_PAGE_SIZE_OPTIONS,
                onPageChange: setIpAddressPage,
                onPageSizeChange: (size) => {
                  setIpAddressPageSize(size);
                  setIpAddressPage(0);
                },
              }}
              emptyState={
                <EmptyState
                  icon={Network}
                  title={t("inventory.ipamWorkspace.ipAddresses.emptyTitle")}
                  description={t("inventory.ipamWorkspace.ipAddresses.emptyDescription", {
                    prefix: selectedNode?.prefix ?? "",
                  })}
                />
              }
            />
            </TabsContent>
            <TabsContent value="ip-ranges" tabIndex={-1} className="contents">
            <DataTable
              scrollLabel={t("inventory.ipamWorkspace.tabs.ip-ranges")}
              className="min-h-0 flex-1"
              columns={ipRangeColumns}
              data={ipRanges}
              getRowKey={(row) => row.id}
              density="compact"
              loading={selectedNode !== null && (ipRangesQuery.isPending || ipRangesQuery.isFetching)}
              error={selectedNode !== null ? ipRangesQuery.error : null}
              onRetry={() => ipRangesQuery.refetch()}
              pagination={{
                page: ipRangePage,
                pageSize: ipRangePageSize,
                total: ipRangesQuery.data?.total ?? 0,
                pageSizeOptions: WORKSPACE_PAGE_SIZE_OPTIONS,
                onPageChange: setIpRangePage,
                onPageSizeChange: (size) => {
                  setIpRangePageSize(size);
                  setIpRangePage(0);
                },
              }}
              emptyState={
                <EmptyState
                  icon={Layers}
                  title={t("inventory.ipamWorkspace.ipRanges.emptyTitle")}
                  description={t("inventory.ipamWorkspace.ipRanges.emptyDescription", {
                    prefix: selectedNode?.prefix ?? "",
                  })}
                />
              }
            />
            </TabsContent>
          </Tabs>
        </section>
        </TabsContent>

        <TabsContent value="inspect" forceMount tabIndex={-1} className={mobilePane === "inspect" ? "contents" : "hidden @min-[64rem]/ipam:contents"}>
        <aside className="@container/inspector min-w-0">
          {selectedNode ? (
            <div className="grid grid-cols-1 content-start items-start gap-4 [overflow-wrap:anywhere] @min-[38rem]/inspector:grid-cols-[1fr_1fr]">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 ref={inspectorTitle} tabIndex={-1} className="min-w-0 rounded-sm font-mono text-sm font-semibold outline-offset-4">{selectedNode.prefix}</h2>
                  <StatusChip
                    status={inventoryResourceStatusTone(selectedNode.status)}
                    label={inventoryResourceStatusLabel(t, selectedNode.status)}
                    className="max-w-full whitespace-normal"
                  />
                </div>
                {selectedNode.breadcrumbs.length > 1 && <p className="text-xs text-muted-foreground">
                  {selectedNode.breadcrumbs.slice(0, -1).join(" / ")}
                </p>}
              </div>

              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">{t("inventory.ipamWorkspace.columns.utilization")}</span>
                  <span className={cn("font-medium tabular-nums", utilizationTone(selectedNode).chipClassName)}>
                    {utilizationLabel(selectedNode, t("inventory.ipamWorkspace.labels.notCalculated"))}
                  </span>
                </div>
                {selectedPercent !== null ? (
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn("h-full rounded-full", utilizationTone(selectedNode).barClassName)}
                      role="progressbar"
                      aria-label={t("inventory.ipamWorkspace.tree.utilizationBarLabel", { prefix: selectedNode.prefix })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={selectedPercent}
                      style={{ width: `${selectedPercent}%` }}
                    />
                  </div>
                ) : null}
              </div>

              <dl className="grid grid-cols-1 gap-3 text-xs @min-[14rem]/inspector:grid-cols-2">
                <div className="min-w-0">
                  <dt className="break-words text-muted-foreground">{t("inventory.ipamWorkspace.inspector.family")}</dt>
                  <dd className="font-medium">IPv{selectedNode.family}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="break-words text-muted-foreground">{t("inventory.ipamWorkspace.columns.children")}</dt>
                  <dd className="font-medium tabular-nums">{selectedNode.child_count}</dd>
                </div>
                <div className="col-span-full min-w-0">
                  <dt className="break-words text-muted-foreground">{t("inventory.ipamWorkspace.labels.markUtilized")}</dt>
                  <dd className="font-medium">{selectedNode.mark_utilized ? t("yes") : t("no")}</dd>
                </div>
              </dl>

              <PrefixPlanning key={selectedNode.id} node={selectedNode} onCreate={canCreatePrefix ? openCreatePrefix : undefined} />
            </div>
          ) : (
            <EmptyState
              icon={Network}
              title={t("inventory.ipamWorkspace.inspector.emptyTitle")}
              description={t("inventory.ipamWorkspace.inspector.emptyDescription")}
            />
          )}
        </aside>
        </TabsContent>
      </div>
      </Tabs>
    </div>
      {canCreatePrefix ? (
        <EntityCreateEditor
          open={createDialogOpen}
          onOpenChange={setCreateDialogOpen}
          rootEntity={PREFIX_ENTITY}
          initialValues={createInitialValues}
          createEntity={createWorkspaceEntity}
          loadOptions={loadCreateOptions}
          isOptionsLoading={isCreateOptionsLoading}
          onVisibleRelatedEntitiesChange={handleVisibleCreateRelatedEntitiesChange}
          onRootCreated={handlePrefixCreated}
        />
      ) : null}
    </>
  );
};

export default IpamWorkspace;
