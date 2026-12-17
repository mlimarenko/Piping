import { Hint } from "@/shared/ui-shared/Hint";
import { Children, Fragment, isValidElement, useMemo, useState, type ReactNode } from "react";
import CollectedPresenceIndicator from "@/features/inventory/CollectedPresenceIndicator";
import CollectedHostFields from "@/features/inventory/CollectedHostFields";
import { useInspectorSections } from "./useInspectorSections";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import InspectorFieldLabel from "@/shared/ui-shared/InspectorFieldLabel";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenuItem } from "@/shared/ui-primitives/dropdown-menu";
import RowActions from "@/shared/ui-shared/RowActions";
import {
  Building2, Server, Network, Map as MapIcon, Tag, Users, Cpu,
  HardDrive, Layers,
  Gauge, Info, Contact as ContactIcon, Loader2,
  Palette, Factory, FileText,
  Mail, Phone, MapPin, Link2, BriefcaseBusiness,
  ChevronRight, ChevronDown,
} from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { treeGroupIconFor } from "@/shared/entity-icon-utils";
import HostMetricsDialog from "@/features/observability/HostMetricsDialog";
import HostMetricsPreviewSection from "@/features/observability/HostMetricsPreviewSection";
import { HostAlertList } from "@/features/observability/HostAlertList";
import type { HostLabelEntry } from "@/features/observability/api";
import HostPlaybookActionsSection from "./HostPlaybookActionsSection";
import HostActivitySection from "./HostActivitySection";
import type { PrepareHostPlaybook } from "@/features/playbooks/hostPlaybookActions";
import type { ConnectionTarget, InventoryEntityKey, Resource } from "@/shared/api/types";
import {
  inventoryResourceDetailHref,
  inventoryResourceEditPath,
  inventoryResourceNewPath,
} from "@/features/inventory/resourceLinks";
import { inventoryResourceStatusLabel } from "@/features/inventory/resourceStatus";
import {
  inventoryInspectorFields,
  inventoryInspectorHasStatus,
} from "@/features/inventory/components/inventory/inventoryInspectorFields";
import {
  curatedSnakeKeys,
  customFieldRows,
  fkEntityForRawKey,
  formatInventoryValue,
  genericInspectorRows,
  type CustomFieldRow,
} from "@/features/inventory/components/inventory/inventoryRawFields";
import { UUID_RE } from "@/shared/lib/ids";
import { inventoryRelationKey, useInventoryRelationLabels } from "@/features/inventory/relationLabels";
import {
  revealEntityCustomFields,
  type CustomFieldEntityKind,
} from "@/features/inventory/custom-fields-api";
import type { TreeGroupKey } from "@/shared/settings/treeConfig";
import { useSetting } from "@/shared/settings/hooks";
import {
  DEFAULT_HOST_CARD_LAYOUT, HOST_CARD_LAYOUT_KEYS, hostCardFieldsInSection,
  isHostCardSectionId, normalizeHostCardLayout, type HostCardLayout, type HostCardFieldSection,
} from "@/shared/settings/hostCardLayout";
import InspectorHeader from "./InspectorHeader";
import type { AdHocCredentialsContext } from "./AdHocCredentialsDialog";
import {
  GROUP_ENTITY,
  entitySupportsContacts,
  useEntityContacts,
  useEntityDetail,
  useHostNetworkInterfaces,
  useInspectorRelation,
  useRelatedEntityNames,
  useResolvedGroupId,
  type InspectorContact,
} from "./inspectorData";
import type { OpenableProtocol } from "./launchPresentation";
import InspectorSection from "./InspectorSection";
import RenderedConfigContextPanel from "@/features/inventory/components/config-contexts/RenderedConfigContextPanel";
import { usePermissions } from "@/shared/auth/permissionsContext";
import RelatedEntitySection, { CopyableDetailRow, RelatedEntityRow, SectionAction } from "./RelatedEntitySection";
import { InspectorCopyButton } from "@/shared/ui-shared/InspectorAction";
import { InspectorFieldRow } from "./InspectorFieldRow";
import { HOST_DETAIL_OMIT_KEYS, HOST_OVERVIEW_FIELDS, hostCardFieldDefinitions, hostCustomFieldId, hostDetailEntity } from "./hostCardFields";
import HostCardLayoutDialog from "./HostCardLayoutDialog";
import HostCardQuickActions from "./HostCardQuickActions";

export type TreeNodeType = TreeGroupKey | "host";

export interface TreeNode {
  type: TreeNodeType;
  id: string;
  name: string;
  host?: ConnectionTarget;
  hosts?: ConnectionTarget[];
  meta?: Record<string, string>;
}

interface Props {
  node: TreeNode;
  monitoringEntry?: HostLabelEntry;
  onClose: () => void;
  onConnect?: (host: ConnectionTarget, protocol: OpenableProtocol, entryId?: string, username?: string) => void;
  /** Opens the ad-hoc credentials dialog (mounted at the workspace level). */
  onOpenAdHoc?: (context: AdHocCredentialsContext) => void;
  /** When true, render full-width as a row below the list instead of a fixed-width side column */
  stacked?: boolean;
  /**
   * Explicit column width in px. When set, the inspector fills that width
   * instead of its default fixed `md:w-80`, so the workspace owns resizing.
   */
  width?: number;
  /** Called when the user selects a playbook from a host node. The workspace owns confirmation and launch. */
  onPlaybookQuickAction?: PrepareHostPlaybook;
  playbookPlacement?: "card" | "inspector";
}

/** Per-field icon for metadata-driven group detail rows; falls back per kind. */
const FIELD_ICONS: Partial<Record<keyof Resource, React.ElementType>> = {
  region: MapIcon,
  parentName: MapIcon,
  site: Building2,
  tenant: Users,
  groupName: Layers,
  siteGroupName: Layers,
  clusterTypeName: Layers,
  clusterGroupName: Layers,
  manufacturerName: Factory,
  napalmDriver: Server,
  color: Palette,
  facility: Factory,
  timeZone: Info,
  physicalAddress: MapIcon,
  shippingAddress: MapIcon,
  latitude: MapIcon,
  longitude: MapIcon,
  description: FileText,
  comments: FileText,
  position: HardDrive,
  face: HardDrive,
  airflow: Network,
  vcpus: Cpu,
  memory: Server,
  disk: HardDrive,
};

const FIELD_HELP_KEY: Readonly<Record<string, string>> = {
  airflow: "connections.inspector.fieldHelp.airflow",
  asns: "connections.inspector.fieldHelp.asns",
  assetTag: "connections.inspector.fieldHelp.assetTag",
  asset_tag: "connections.inspector.fieldHelp.assetTag",
  cluster: "connections.inspector.fieldHelp.cluster",
  cluster_group: "connections.inspector.fieldHelp.clusterGroup",
  clusterGroupName: "connections.inspector.fieldHelp.clusterGroup",
  cluster_type: "connections.inspector.fieldHelp.clusterType",
  clusterTypeName: "connections.inspector.fieldHelp.clusterType",
  color: "connections.inspector.fieldHelp.color",
  comments: "connections.inspector.fieldHelp.comments",
  created_at: "connections.inspector.fieldHelp.created",
  custom_fields: "connections.inspector.fieldHelp.customFields",
  description: "connections.inspector.fieldHelp.description",
  deviceType: "connections.inspector.fieldHelp.type",
  external_id: "connections.inspector.fieldHelp.externalId",
  face: "connections.inspector.fieldHelp.face",
  facility: "connections.inspector.fieldHelp.facility",
  groupName: "connections.inspector.fieldHelp.group",
  id: "connections.inspector.fieldHelp.id",
  latitude: "connections.inspector.fieldHelp.latitude",
  longitude: "connections.inspector.fieldHelp.longitude",
  manufacturer: "connections.inspector.fieldHelp.manufacturer",
  manufacturerName: "connections.inspector.fieldHelp.manufacturer",
  napalm_driver: "connections.inspector.fieldHelp.napalmDriver",
  name: "connections.inspector.fieldHelp.name",
  napalmDriver: "connections.inspector.fieldHelp.napalmDriver",
  parentName: "connections.inspector.fieldHelp.parent",
  physical_address: "connections.inspector.fieldHelp.physicalAddress",
  physicalAddress: "connections.inspector.fieldHelp.physicalAddress",
  piping_synced_at: "connections.inspector.fieldHelp.pipingSyncedAt",
  platform: "connections.inspector.fieldHelp.platform",
  position: "connections.inspector.fieldHelp.position",
  primary_ip: "connections.inspector.fieldHelp.primaryIp",
  primaryIp: "connections.inspector.fieldHelp.primaryIp",
  region: "connections.inspector.fieldHelp.region",
  role: "connections.inspector.fieldHelp.role",
  serial: "connections.inspector.fieldHelp.serial",
  serial_number: "connections.inspector.fieldHelp.serial",
  shipping_address: "connections.inspector.fieldHelp.shippingAddress",
  shippingAddress: "connections.inspector.fieldHelp.shippingAddress",
  site: "connections.inspector.fieldHelp.site",
  siteGroupName: "connections.inspector.fieldHelp.siteGroup",
  slug: "connections.inspector.fieldHelp.slug",
  status: "connections.inspector.fieldHelp.status",
  tags: "connections.inspector.fieldHelp.tags",
  tenant: "connections.inspector.fieldHelp.tenant",
  time_zone: "connections.inspector.fieldHelp.timeZone",
  timeZone: "connections.inspector.fieldHelp.timeZone",
  type: "connections.inspector.fieldHelp.type",
  updated: "connections.inspector.fieldHelp.updated",
  updated_at: "connections.inspector.fieldHelp.updated",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function customFieldRevealKindForEntity(entity: InventoryEntityKey | null): CustomFieldEntityKind | null {
  switch (entity) {
    case "Sites":
      return "sites";
    case "Devices":
      return "devices";
    case "Regions":
      return "regions";
    case "Clusters":
      return "clusters";
    case "Tenants":
      return "tenants";
    case "Virtual Machines":
      return "virtual-machines";
    default:
      return null;
  }
}

function hasCustomFieldPayload(
  raw?: Record<string, unknown>,
  fallback?: Record<string, unknown> | null,
): boolean {
  return [
    raw?.custom_fields,
    raw?.custom_field_data,
    fallback,
  ].some((candidate) => isRecord(candidate) && Object.keys(candidate).length > 0);
}

function mergeRevealedCustomFields(
  raw: Record<string, unknown> | undefined,
  fallback: Record<string, unknown> | null | undefined,
  revealed: Record<string, unknown> | undefined,
): { raw: Record<string, unknown> | undefined; fallback: Record<string, unknown> | null | undefined } {
  if (!revealed || Object.keys(revealed).length === 0) return { raw, fallback };

  if (raw && isRecord(raw.custom_fields)) {
    return {
      raw: { ...raw, custom_fields: { ...raw.custom_fields, ...revealed } },
      fallback,
    };
  }

  if (raw && isRecord(raw.custom_field_data)) {
    return {
      raw: { ...raw, custom_field_data: { ...raw.custom_field_data, ...revealed } },
      fallback,
    };
  }

  if (isRecord(fallback)) {
    return { raw, fallback: { ...fallback, ...revealed } };
  }

  return { raw, fallback };
}

const TreeNodeInspector = ({
  node,
  monitoringEntry,
  onClose,
  onConnect,
  onOpenAdHoc,
  stacked = false,
  width,
  onPlaybookQuickAction,
  playbookPlacement = "inspector",
}: Props) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { can, scopeKey } = usePermissions();
  const canUpdateInventory = can("UPDATE", "INVENTORY");
  const canReadInventory = can("READ", "INVENTORY");
  const canCreateInventory = can("CREATE", "INVENTORY");
  const { expandedSections, toggleSection } = useInspectorSections();
  const isHost = node.type === "host" && !!node.host;
  const hostTargetKind = node.host?.targetKind;
  const cardKind = hostTargetKind ?? "device";
  const preference = useSetting(HOST_CARD_LAYOUT_KEYS[cardKind], DEFAULT_HOST_CARD_LAYOUT, {
    enabled: isHost, normalize: normalizeHostCardLayout,
  });
  const layout = isHost ? preference.value : undefined;
  const enabled = (key: string) => !layout || layout.sections.some((section) => section.id === key && section.enabled);
  const sectionOpen = (key: string) => enabled(key) && expandedSections.includes(key);
  const openRules = layout?.sections.filter((section) => section.enabled && expandedSections.includes(section.id))
    .flatMap((section) => section.fields.filter((field) => field.visibility !== "hidden")) ?? [];
  const openPlacementFields = new Set<string>(HOST_OVERVIEW_FIELDS[cardKind].map((field) => field.key));
  const [layoutEditorOpen, setLayoutEditorOpen] = useState(false);
  const [showMetrics, setShowMetrics] = useState(false);
  const [hasConfiguredMetrics, setHasConfiguredMetrics] = useState(false);

  // Reset the metrics panel when the inspected node changes. Done during render
  // via a key sentinel (React's recommended alternative to a setState-in-effect)
  // so switching nodes never triggers a cascading re-render.
  const nodeKey = `${node.type}:${node.id}:${node.host?.id ?? ""}`;
  const [prevNodeKey, setPrevNodeKey] = useState(nodeKey);
  if (prevNodeKey !== nodeKey) {
    setPrevNodeKey(nodeKey);
    setHasConfiguredMetrics(false);
    setShowMetrics(false);
    setLayoutEditorOpen(false);
  }
  const detailsSectionOpen = sectionOpen("details");
  const customFieldsSectionOpen = sectionOpen("custom-fields") || openRules.some((rule) => rule.id.startsWith("custom:"));
  const detailsFetchEnabled = canReadInventory && (detailsSectionOpen || customFieldsSectionOpen ||
    (isHost && (layoutEditorOpen || openRules.some((rule) => !openPlacementFields.has(rule.id)))));

  const hosts = node.hosts || (node.host ? [node.host] : []);
  const roleIconHost = node.type === "role" ? hosts.find(host => host.roleIconDataUrl || host.roleIconName) : undefined;

  // ── Detail/contacts data layer ──
  // ConnectionTarget nodes fetch their device/VM detail by UUID (targetKind-
  // aware); group nodes resolve an entity UUID first (FK from a host, else
  // name→id from the cached list).
  const groupType = isHost ? null : (node.type as Exclude<typeof node.type, "host">);
  // Host detail entity is targetKind-aware: device → Devices/deviceId,
  // virtual_machine → Virtual Machines/vmId; the bare host id is a fallback.
  const hostEntity: InventoryEntityKey | null = isHost
    ? hostDetailEntity(hostTargetKind)
    : null;
  const hostEntityId = isHost
    ? (hostTargetKind === "virtual_machine" ? node.host?.vmId : node.host?.deviceId) ?? node.host?.id
    : undefined;

  const contactsSectionOpen = sectionOpen("contacts") && entitySupportsContacts(node.type);
  const relationSections: Partial<Record<Exclude<TreeNodeType, "host">, string[]>> = {
    site: ["site-devices", "site-racks", "site-locations"],
    region: ["region-sites"],
    tenant: ["tenant-devices", "tenant-vms"],
    cluster: ["cluster-devices", "cluster-vms"],
  };
  const relationSectionOpen = groupType != null && (relationSections[groupType] ?? []).some((key) => expandedSections.includes(key));
  const groupFkFromHost = groupType
    ? hostGroupFk(hosts[0], groupType)
    : undefined;
  const groupResolutionEnabled = !isHost && (canReadInventory || Boolean(groupFkFromHost && (canUpdateInventory || canCreateInventory)));
  const groupResolved = useResolvedGroupId(
    groupType ?? "site",
    node.name,
    groupFkFromHost,
    groupResolutionEnabled,
  );
  const entityUuid = isHost ? hostEntityId : groupResolved.id;
  const relationIdentityError = relationSectionOpen && !groupResolved.loading && !entityUuid
    ? new Error("Unable to resolve relation parent")
    : null;
  const detailEntity = isHost ? hostEntity : groupType ? GROUP_ENTITY[groupType] : null;
  const detailQuery = useEntityDetail(detailEntity, entityUuid, detailsFetchEnabled);
  const detail = canReadInventory && !detailQuery.isError ? detailQuery.data?.resource : undefined;
  const displayName = detail?.name || node.name;
  const detailRaw = detail ? detailQuery.data?.raw : undefined;
  const customFieldEntityKind = customFieldRevealKindForEntity(detailEntity);
  const detailCustomFields = (detail as { customFields?: Record<string, unknown> | null } | undefined)?.customFields;
  const revealedCustomFieldsQuery = useQuery({
    queryKey: ["inspector", "customFieldsReveal", customFieldEntityKind, entityUuid, scopeKey],
    queryFn: ({ signal }) => revealEntityCustomFields(customFieldEntityKind as CustomFieldEntityKind, entityUuid as string, signal),
    enabled:
      canReadInventory && customFieldsSectionOpen &&
      Boolean(customFieldEntityKind) &&
      Boolean(entityUuid) &&
      hasCustomFieldPayload(detailRaw, detailCustomFields),
    retry: false,
    staleTime: 5 * 60 * 1000,
  });
  const mergedCustomFields = useMemo(
    () => mergeRevealedCustomFields(detailRaw, detailCustomFields, revealedCustomFieldsQuery.data),
    [detailRaw, detailCustomFields, revealedCustomFieldsQuery.data],
  );
  const customFields = useMemo(() => {
    if (!detail) return [];
    return customFieldRows(mergedCustomFields.raw, mergedCustomFields.fallback, isHost);
  }, [detail, isHost, mergedCustomFields]);
  const detailsLoading = detailsFetchEnabled && (detailQuery.isLoading || groupResolved.loading);
  const detailsUnavailable =
    detailsFetchEnabled &&
    Boolean(entityUuid) &&
    !detail &&
    !detailQuery.isLoading &&
    !groupResolved.loading;
  const detailsHasRows = !isHost && Boolean(detail && detailEntity && (
    (inventoryInspectorHasStatus(detailEntity) && detail.status) ||
    inventoryInspectorFields(detailEntity).some((field) =>
      !formatInventoryValue(detail[field.key]).isEmpty ||
      (field.idKey && !formatInventoryValue(detail[field.idKey]).isEmpty)) ||
    (detailRaw && genericInspectorRows(detailRaw, curatedSnakeKeys(detailEntity, false)).some((row) => !row.isEmpty))
  ));
  // While the body is unresolved show the expander so the lazy fetch can start.
  // Once a loaded detail proves it empty, the collapsed expander disappears
  // instead of remaining as a permanent empty section; an open body stays
  // visible so the user sees the result.
  const showDetailsSection =
    canReadInventory && Boolean(detailEntity && entityUuid) &&
    (isHost || detailsSectionOpen || !detail || detailsHasRows);

  // Editing opens the canonical full-page inventory editor and returns to this
  // exact workspace URL; the inspector has no in-workspace edit overlay.
  const returnTo = `${location.pathname}${location.search}${location.hash}`;
  const detailRows = useDetailRows({
    entity: detailEntity, detail, raw: detailRaw, host: isHost, omitKeys: isHost ? HOST_DETAIL_OMIT_KEYS : undefined,
    enabled: detailsFetchEnabled && Boolean(detail), canRead: canReadInventory, returnTo, t,
  });
  const openEdit = (entity: InventoryEntityKey, id: string) => {
    void navigate(inventoryResourceEditPath(entity, id, returnTo));
  };
  // Clicking a related-entity row navigates to that entity's canonical editor;
  // without UPDATE the rows keep their inventory deep-link.
  const onEditRelated = canUpdateInventory
    ? (entity: InventoryEntityKey, id: string) => openEdit(entity, id)
    : undefined;
  const groupLabel = groupType && detailEntity
    ? t(`inventory.resources.entities.${detailEntity}.one`, { defaultValue: groupType })
    : groupType;

  // Assignments and Contact records use distinct canonical editors.
  const contactTarget = attachTarget(node);
  const contactObjectId = isHost ? contactTarget?.objectId : entityUuid;
  // Fetch the assignment roster and its catalog only when contacts are visible.
  const {
    contacts,
    loading: contactsLoading,
    count: contactsCount,
    countLoading: contactsCountLoading,
    error: contactsError,
  } = useEntityContacts(contactTarget?.objectType, canReadInventory && (enabled("contacts") || layout?.actions.includes("contacts")) ? contactObjectId : undefined,
    canReadInventory && (contactsSectionOpen || Boolean(layout?.actions.includes("contacts"))));
  const canAssignContact = canCreateInventory && Boolean(contactTarget?.objectType) && Boolean(contactObjectId);
  const contactAssignmentPath = (back: string) => {
    if (!canAssignContact || !contactTarget || !contactObjectId) return undefined;
    const path = inventoryResourceNewPath("Contact Assignments", back);
    const params = new URLSearchParams({ object_type: contactTarget.objectType, object_id: contactObjectId });
    return `${path}&${params}`;
  };
  const contactAssignmentHref = contactAssignmentPath(returnTo);

  // ── Relations registry data layer ──
  // A fixed superset of relation hooks is called UNCONDITIONALLY (rules-of-hooks)
  // — each is `enabled`-gated on its section being expanded AND the parent UUID
  // being resolved, so a hook only fetches for the node type that renders it.
  // Interfaces and their addresses share the expanded interfaces section.
  const networkEager = canReadInventory && isHost && (sectionOpen("interfaces") || sectionOpen("ip-addresses-other"));
  const network = useHostNetworkInterfaces(hostTargetKind, canReadInventory ? hostEntityId : undefined, networkEager);
  // Orphan IP addresses: grouped under an interface id that is NOT in the host's
  // interface list (e.g. an interface filtered out or not yet loaded). The nested
  // Interfaces section renders each interface's own IPs inline; these leftovers get
  // a small fallback group so they are never silently dropped.
  // Non-interface assignments are excluded by the data hook.
  const orphanIpAddresses = useMemo(() => {
    const knownInterfaceIds = new Set(network.interfaces.map((iface) => iface.id));
    const orphans: Resource[] = [];
    for (const [interfaceId, addresses] of network.addressesByInterfaceId) {
      if (knownInterfaceIds.has(interfaceId)) continue;
      orphans.push(...addresses);
    }
    return orphans;
  }, [network.interfaces, network.addressesByInterfaceId]);

  const siteId = canReadInventory && groupType === "site" ? entityUuid : undefined;
  const regionId = canReadInventory && groupType === "region" ? entityUuid : undefined;
  const tenantId = canReadInventory && groupType === "tenant" ? entityUuid : undefined;
  const clusterId = canReadInventory && groupType === "cluster" ? entityUuid : undefined;

  // Relation rows are loaded only when their section is expanded.
  const siteDevices = useInspectorRelation("site-devices", siteId, sectionOpen("site-devices"));
  const siteRacks = useInspectorRelation("site-racks", siteId, sectionOpen("site-racks"));
  const siteLocations = useInspectorRelation("site-locations", siteId, sectionOpen("site-locations"));
  const regionSites = useInspectorRelation("region-sites", regionId, sectionOpen("region-sites"));
  const tenantDevices = useInspectorRelation("tenant-devices", tenantId, sectionOpen("tenant-devices"));
  const tenantVms = useInspectorRelation("tenant-vms", tenantId, sectionOpen("tenant-vms"));
  const clusterDevices = useInspectorRelation("cluster-devices", clusterId, sectionOpen("cluster-devices"));
  const clusterVms = useInspectorRelation("cluster-vms", clusterId, sectionOpen("cluster-vms"));

  const groupMetaEntries = isHost ? [] : Object.entries(node.meta ?? {}).filter(([, value]) => value.trim());
  const showOverviewSection = isHost || groupMetaEntries.length > 0;
  const hostFields = node.host ? [
    ...hostOverviewRows(node.host, canReadInventory, returnTo, t),
    ...(detail ? [hostPrimaryIpRow(detail, returnTo, t), ...detailRows] : []),
    ...customFields.map((row): DisplayRow => ({
      id: hostCustomFieldId(row.key), section: "custom-fields", label: row.label, value: row.value, kind: "scalar", isEmpty: !row.value.trim(),
    })),
  ] : [];
  const fieldsForEditor = layoutEditorOpen
    ? [...new Map([...hostFields, ...hostCardFieldDefinitions(cardKind, t)].map(({ id, label, section }) =>
      [id, { id, label, section }] as const)).values()]
    : [];
  const hostSectionFields = (key: string) => {
    const section = layout?.sections.find((item) => item.id === key);
    if (!layout || !section?.enabled || !sectionOpen(key)) return null;
    const rows = hostCardFieldsInSection(layout, section, hostFields).filter(({ field, visibility }) => visibility === "always" || !field.isEmpty);
    const needsDetails = canReadInventory && (key === "details" || key === "custom-fields" ||
      section.fields.some((rule) => rule.visibility !== "hidden" && !openPlacementFields.has(rule.id)));
    if (needsDetails && detailsLoading) return <LoadingRow t={t} />;
    if (needsDetails && detailsUnavailable) return (
      <div role="alert" className="flex flex-wrap items-center gap-2">
        <MutedRow text={t("hostCardLayout.detailsLoadFailed")} />
        <Button type="button" size="sm" variant="outline" onClick={() => void detailQuery.refetch()}>{t("retry")}</Button>
      </div>
    );
    const collected = key === "details" && Array.isArray(detailRaw?.collected_host_fields) && detailRaw.collected_host_fields.length > 0;
    return (
      <>
        {rows.map(({ field, visibility }) => renderDisplayRow(field, t, visibility === "always"))}
        {collected && <CollectedHostFields value={detailRaw?.collected_host_fields} />}
        {rows.length === 0 && !collected && <MutedRow text={t("hostCardLayout.noFields")} />}
      </>
    );
  };

  // Interface entity for the host interfaces section.
  const interfaceEntity: InventoryEntityKey =
    hostTargetKind === "virtual_machine" ? "VM Interfaces" : "Interfaces";
  const interfacesTitle =
    hostTargetKind === "virtual_machine"
      ? t("connections.inspector.relations.vmInterfaces")
      : t("connections.inspector.relations.networkInterfaces");

  return (
    <>
      <section
        className={cn(
          "@container flex min-h-0 flex-1 flex-col overflow-hidden bg-card text-card-foreground text-sm",
          stacked
            ? "w-full h-full min-h-0"
            : "w-full md:w-80",
        )}
        style={!stacked && width ? { width } : undefined}
      >
      {/* Identity shares the scroll viewport so long names cannot displace details. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
      <InspectorHeader
        name={displayName}
        host={isHost ? node.host : undefined}
        group={groupType ? {
          label: `${groupLabel} · ${t("connections.hostsCount", { count: hosts.length })}`,
          icon: { fallback: treeGroupIconFor(groupType), iconName: roleIconHost?.roleIconName, customDataUrl: roleIconHost?.roleIconDataUrl },
        } : undefined}
        entity={detailEntity}
        entityId={entityUuid}
        onClose={onClose}
        onConnect={onConnect}
        onOpenAdHoc={onOpenAdHoc}
        connectExpanded={expandedSections.includes("connect")}
        onToggleConnect={() => toggleSection("connect")}
        settingsAction={isHost ? <HostCardLayoutDialog
          key={nodeKey} kind={cardKind} fields={fieldsForEditor} open={layoutEditorOpen}
          onOpenChange={setLayoutEditorOpen} preference={preference}
        /> : undefined}
      />

      {layout && hostEntity && entityUuid && <HostCardQuickActions
        key={nodeKey} actions={layout.actions} entity={hostDetailEntity(cardKind)} entityId={entityUuid} name={displayName}
        contacts={{ contacts, loading: contactsLoading, count: contactsCount, countLoading: contactsCountLoading, error: contactsError }}
        canRead={canReadInventory} canUpdate={canUpdateInventory} assignContact={contactAssignmentPath}
      />}

      <InspectorSections layout={layout}>
        {/* Overview: synchronous host data only. Group nodes no longer render
            self/aggregate rows; entity facts live in the metadata-driven
            Details section. */}
        {showOverviewSection && (
          <Section title={isHost ? t("connections.inspector.placementAndRole", { defaultValue: "Placement and role" }) : t("connections.inspector.info")} icon={Cpu} sectionKey="overview" expanded={expandedSections} onToggle={toggleSection}>
            {node.type === "host" && node.host ? (
              hostSectionFields("overview")
            ) : (
              <>
                {groupMetaEntries.map(([k, v]) => (
                  <InspectorFieldRow key={k} icon={Tag} label={k} help={inspectorFieldHelp(t, k)} value={v} t={t} />
                ))}
              </>
            )}
          </Section>
        )}

        {/* Details: the entity's own fields, fetched lazily by UUID. */}
        {showDetailsSection && (
          <Section title={isHost ? t("connections.inspector.properties", { defaultValue: "Properties" }) : t("connections.inspector.details")} icon={Info} sectionKey="details" expanded={expandedSections} onToggle={toggleSection}>
            {detailsLoading ? (
              <LoadingRow t={t} />
            ) : isHost ? hostSectionFields("details") : detail ? (
              detailRows.filter((row) => !row.isEmpty).map((row) => renderDisplayRow(row, t))
            ) : (
              <MutedRow text={t("connections.inspector.detailsUnavailable")} />
            )}
          </Section>
        )}

        {canReadInventory && (isHost || customFields.length > 0 || !detail) && detailEntity && (
          <Section
            title={t("customFields.entity.section")}
            icon={Tag}
            sectionKey="custom-fields"
            expanded={expandedSections}
            onToggle={toggleSection}
          >
            {isHost ? hostSectionFields("custom-fields") : detailsLoading ? <LoadingRow t={t} /> : detailsUnavailable ? (
              <MutedRow text={t("connections.inspector.detailsUnavailable")} />
            ) : <CustomFieldRows rows={customFields} />}
          </Section>
        )}

        {/* Config context — rendered, inheritance-resolved (devices/VMs only).
            Collapsed by default so it only fetches when opened. */}
        {(canReadInventory || canUpdateInventory) && (detailEntity === "Devices" || detailEntity === "Virtual Machines") && entityUuid && (
          <Section
            title={t("configContexts.rendered.section")}
            icon={Layers}
            sectionKey="config-context"
            expanded={expandedSections}
            onToggle={toggleSection}
           >
            {canUpdateInventory && (
              <SectionAction href={inventoryResourceEditPath(detailEntity, entityUuid, returnTo, "local-context")} label={t("connections.inspector.editLocalContext")} />
            )}
            {canReadInventory && <RenderedConfigContextPanel
              kind={detailEntity === "Virtual Machines" ? "virtual-machine" : "device"}
              entityId={entityUuid}
              showHeader={false}
            />}
          </Section>
        )}

        {/* Related collections are shown below the object's own fields. */}

        {/* Host (device/VM): nested Interfaces (each expands to its own IP
            addresses, mirroring the edit form) → optional orphan IP group →
            Contacts. */}
        {isHost && (canReadInventory || canUpdateInventory) && (
          <>
            <RelatedEntitySection
              title={interfacesTitle}
              icon={Network}
              sectionKey="interfaces"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={canReadInventory ? network.interfaces : []}
              loading={network.loading}
              error={network.error}
              count={network.interfacesLoaded ? network.interfaces.length : undefined}
              countLoading={networkEager && !network.interfacesLoaded}
              renderRow={interfaceRow(interfaceEntity, network.addressesByInterfaceId, onEditRelated, returnTo, t)}
              sectionAction={canUpdateInventory && hostEntity && hostEntityId ? { href: inventoryResourceEditPath(hostEntity, hostEntityId, returnTo, "interfaces"), label: t("connections.inspector.manageInterfaces") } : undefined}
              emptyText={t("connections.inspector.relations.noInterfaces")}
              keepEmpty
              t={t}
            />
            {/* Orphan IPs (interface id not in the interface list) keep a small
                fallback group so they are never silently dropped. */}
            {canReadInventory && (orphanIpAddresses.length > 0 || (!enabled("interfaces") && enabled("ip-addresses-other"))) && (
              <RelatedEntitySection
                title={t("connections.inspector.relations.otherIpAddresses")}
                icon={Network}
                sectionKey="ip-addresses-other"
                expandedSections={expandedSections}
                onToggle={toggleSection}
                items={orphanIpAddresses}
                loading={network.loading}
                error={network.error}
                count={orphanIpAddresses.length}
                countLoading={networkEager && !network.addressesLoaded}
                renderRow={ipAddressRow(onEditRelated, returnTo, t)}
                emptyText={t("connections.inspector.relations.noIpAddresses")}
                keepEmpty={!enabled("interfaces")}
                t={t}
              />
            )}
          </>
        )}

        {/* Site: Devices → Racks → Locations (read-only lists). */}
        {canReadInventory && groupType === "site" && (
          <>
            <RelatedEntitySection
              title={t("connections.inspector.relations.devices")}
              icon={Server}
              sectionKey="site-devices"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={siteDevices.items}
              loading={siteDevices.loading || groupResolved.loading}
              error={siteDevices.error ?? relationIdentityError}
              count={siteDevices.count}
              countLoading={siteDevices.countLoading}
              renderRow={deviceRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noDevices")}
              t={t}
            />
            <RelatedEntitySection
              title={t("connections.inspector.relations.racks")}
              icon={HardDrive}
              sectionKey="site-racks"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={siteRacks.items}
              loading={siteRacks.loading || groupResolved.loading}
              error={siteRacks.error ?? relationIdentityError}
              count={siteRacks.count}
              countLoading={siteRacks.countLoading}
              renderRow={rackRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noRacks")}
              t={t}
            />
            <RelatedEntitySection
              title={t("connections.inspector.relations.locations")}
              icon={MapIcon}
              sectionKey="site-locations"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={siteLocations.items}
              loading={siteLocations.loading || groupResolved.loading}
              error={siteLocations.error ?? relationIdentityError}
              count={siteLocations.count}
              countLoading={siteLocations.countLoading}
              renderRow={locationRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noLocations")}
              t={t}
            />
          </>
        )}

        {/* Region: Sites (read-only list). */}
        {canReadInventory && groupType === "region" && (
          <RelatedEntitySection
            title={t("connections.inspector.relations.sites")}
            icon={Building2}
            sectionKey="region-sites"
            expandedSections={expandedSections}
            onToggle={toggleSection}
            items={regionSites.items}
            loading={regionSites.loading || groupResolved.loading}
            error={regionSites.error ?? relationIdentityError}
            count={regionSites.count}
            countLoading={regionSites.countLoading}
            renderRow={siteRow(onEditRelated, returnTo, t)}
            emptyText={t("connections.inspector.relations.noSites")}
            t={t}
          />
        )}

        {/* Tenant: Devices → Virtual Machines (read-only lists). */}
        {canReadInventory && groupType === "tenant" && (
          <>
            <RelatedEntitySection
              title={t("connections.inspector.relations.devices")}
              icon={Server}
              sectionKey="tenant-devices"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={tenantDevices.items}
              loading={tenantDevices.loading || groupResolved.loading}
              error={tenantDevices.error ?? relationIdentityError}
              count={tenantDevices.count}
              countLoading={tenantDevices.countLoading}
              renderRow={deviceRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noDevices")}
              t={t}
            />
            <RelatedEntitySection
              title={t("connections.inspector.relations.virtualMachines")}
              icon={Cpu}
              sectionKey="tenant-vms"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={tenantVms.items}
              loading={tenantVms.loading || groupResolved.loading}
              error={tenantVms.error ?? relationIdentityError}
              count={tenantVms.count}
              countLoading={tenantVms.countLoading}
              renderRow={vmRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noVirtualMachines")}
              t={t}
            />
          </>
        )}

        {/* Cluster: Devices → Virtual Machines (read-only lists). */}
        {canReadInventory && groupType === "cluster" && (
          <>
            <RelatedEntitySection
              title={t("connections.inspector.relations.devices")}
              icon={Server}
              sectionKey="cluster-devices"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={clusterDevices.items}
              loading={clusterDevices.loading || groupResolved.loading}
              error={clusterDevices.error ?? relationIdentityError}
              count={clusterDevices.count}
              countLoading={clusterDevices.countLoading}
              renderRow={deviceRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noDevices")}
              t={t}
            />
            <RelatedEntitySection
              title={t("connections.inspector.relations.virtualMachines")}
              icon={Cpu}
              sectionKey="cluster-vms"
              expandedSections={expandedSections}
              onToggle={toggleSection}
              items={clusterVms.items}
              loading={clusterVms.loading || groupResolved.loading}
              error={clusterVms.error ?? relationIdentityError}
              count={clusterVms.count}
              countLoading={clusterVms.countLoading}
              renderRow={vmRow(onEditRelated, returnTo, t)}
              emptyText={t("connections.inspector.relations.noVirtualMachines")}
              t={t}
            />
          </>
        )}

        {/* The row opens Contact; its menu also opens the assignment editor. */}
        {(canReadInventory || canAssignContact) && entitySupportsContacts(node.type) && (
          <RelatedEntitySection
            title={t("connections.inspector.relations.contacts")}
            icon={ContactIcon}
            sectionKey="contacts"
            expandedSections={expandedSections}
            onToggle={toggleSection}
            items={canReadInventory ? contacts : []}
            count={contactsCount}
            countLoading={contactsCountLoading}
            loading={contactsLoading || (!entityUuid && groupResolved.loading)}
            error={contactsError}
            renderRow={contactRow(onEditRelated, returnTo, t)}
            sectionAction={contactAssignmentHref ? { href: contactAssignmentHref, label: t("connections.inspector.assignContact") } : undefined}
            emptyText={t("connections.inspector.relations.noContacts")}
            keepEmpty={isHost}
            t={t}
          />
        )}

        {node.type === "host" && node.host && onPlaybookQuickAction && (
          <HostPlaybookActionsSection key="playbooks" targetId={node.host.id} placement={playbookPlacement} expanded={expandedSections} onToggle={toggleSection}
            onLaunch={(item, opener) => { if (node.host) onPlaybookQuickAction(node.host, item, () => opener); }} />
        )}
        {node.type === "host" && node.host && (
          <Section title={t("observability.selectedMetrics")} icon={Gauge} sectionKey="metrics" expanded={expandedSections} onToggle={toggleSection}>
            <HostAlertList entry={monitoringEntry} />
            <HostMetricsPreviewSection
              host={node.host}
              kind={node.host.targetKind === "virtual_machine" ? "vm" : "device"}
              onConfiguredMetricsChange={setHasConfiguredMetrics}
              emptyLabel={t("hostCardLayout.noMetrics")}
            />
            {hasConfiguredMetrics && (
              <Button type="button" size="sm" variant="outline" onClick={() => setShowMetrics(true)}>
                {t("connections.inspector.viewMetrics")}
              </Button>
            )}
          </Section>
        )}
        {node.type === "host" && node.host && (
          <HostActivitySection key="activity" hostId={node.host.id} expanded={expandedSections} onToggle={toggleSection} />
        )}
        {layout?.sections.map(({ id, title }) => title && !isHostCardSectionId(id) && (
          <Section key={id} title={title} icon={Info} sectionKey={id} expanded={expandedSections} onToggle={toggleSection}>
            {hostSectionFields(id)}
          </Section>
        ))}
      </InspectorSections>

      </div>
      </section>

      {node.type === "host" && node.host && hasConfiguredMetrics && (
        <HostMetricsDialog host={node.host} open={showMetrics} onOpenChange={setShowMetrics} />
      )}
    </>
  );
};

/* ── Sub-components ── */

type Translate = (k: string, opts?: Record<string, unknown>) => string;

function inspectorFieldHelp(t: Translate, key: string): string | undefined {
  const helpKey = FIELD_HELP_KEY[key];
  return helpKey ? t(helpKey) : undefined;
}

/** Local alias for the shared collapsible section shell (single source of truth
 * in {@link InspectorSection}); the inspector's many call sites keep using
 * `<Section …>`. */
const Section = InspectorSection;

function InspectorSections({ layout, children }: { layout?: HostCardLayout; children: ReactNode }) {
  if (!layout) return <div>{children}</div>;
  const sections = new Map<string, ReactNode>();
  const collect = (nodes: ReactNode) => Children.forEach(nodes, (node) => {
    if (!isValidElement<{ sectionKey?: string; children?: ReactNode }>(node)) return;
    if (node.type === Fragment) collect(node.props.children);
    else if (node.props.sectionKey || node.key) sections.set(node.props.sectionKey ?? String(node.key), node);
  });
  collect(children);
  return <div>{layout.sections.map(({ id, enabled }) => enabled && <Fragment key={id}>{sections.get(id)}</Fragment>)}</div>;
}

/** Multiline long-text row (textarea fields) with a show all / hide toggle. */
const ExpandableTextRow = ({ icon: Icon, label, help, value, t }: {
  icon?: React.ElementType; label: string; help?: string; value: string; t: Translate;
}) => {
  const [expanded, setExpanded] = useState(false);
  const isLong = value.length > 120 || value.includes("\n");
  return (
    <div className="group/inspector-row text-xs py-0.5">
      <div className="mb-0.5 flex items-start justify-between gap-2">
        <div className="min-w-0 text-muted-foreground">
          <InspectorFieldLabel icon={Icon} label={label} help={help} iconClassName="h-2.5 w-2.5" />
        </div>
        <InspectorCopyButton label={label} value={value} />
      </div>
      <p className={cn("text-foreground whitespace-pre-wrap break-words", !expanded && isLong && "line-clamp-3")}>
        {value}
      </p>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-0.5 text-xs text-primary hover:underline"
        >
          {expanded ? t("connections.inspector.hide") : t("connections.inspector.showAll")}
        </button>
      )}
    </div>
  );
};

const LoadingRow = ({ t }: { t: (k: string) => string }) => (
  <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
    <Loader2 className="h-3 w-3 animate-spin" />
    <span>{t("loading")}</span>
  </div>
);

const MutedRow = ({ text }: { text: string }) => (
  <p className="text-xs text-muted-foreground py-0.5">{text}</p>
);

const CustomFieldRows = ({ rows }: { rows: CustomFieldRow[] }) => (
  <div className="space-y-0.5">
    {rows.map((row) => (
      <CopyableInspectorFieldRow key={row.key} row={row} />
    ))}
  </div>
);

const CopyableInspectorFieldRow = ({ row }: { row: CustomFieldRow }) => (
  <div
    className="group/inspector-row grid grid-cols-[minmax(0,42%)_minmax(0,1fr)_36px] items-start gap-1.5 py-1 text-sm"
    data-custom-field-row
  >
    <div className="min-w-0 text-muted-foreground">
      <InspectorFieldLabel label={row.label} />
    </div>
    <span className="min-w-0 cursor-text select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-right text-foreground">
      {row.value}
    </span>
    <InspectorCopyButton label={row.label} value={row.value} />
  </div>
);

/* ── Relation row factories ──
 * Thin functions producing a single RelatedEntityRow per item. Secondary fields
 * are plain muted text; the whole row links to the entity's edit form. */

const statusLabel = (t: Translate, status?: string): string | undefined =>
  status ? inventoryResourceStatusLabel(t, status) || undefined : undefined;

/** Without an edit handler, rows retain their read-only inventory links. */
type OnEditRow = ((entity: InventoryEntityKey, id: string) => void) | undefined;

const contactRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (c: InspectorContact) => {
  const contactId = c.contactId;
  return (
    <div key={c.id} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <RelatedEntityRow
          icon={ContactIcon}
          label={c.name}
          secondary1={c.role}
          secondary2={c.priority ? `P${c.priority}` : undefined}
          href={inventoryResourceDetailHref("Contacts", contactId, returnTo)}
          onActivate={onEdit && contactId ? () => onEdit("Contacts", contactId) : undefined}
          linkScope="label"
          ariaLabel={`${t("connections.inspector.relations.contacts")}: ${c.name}`}
          details={contactDetails(c)}
        />
      </div>
      {onEdit && (
        <RowActions label={`${t("actions")}: ${c.name}`}>
          {contactId && (
            <DropdownMenuItem onSelect={() => onEdit("Contacts", contactId)}>
              {t("connections.inspector.editContact")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => onEdit("Contact Assignments", c.id)}>
            {t("connections.inspector.editContactAssignment")}
          </DropdownMenuItem>
        </RowActions>
      )}
    </div>
  );
};

const CONTACT_DETAIL_FIELDS: Array<{
  key: keyof Pick<InspectorContact, "title" | "phone" | "email" | "address" | "link" | "description" | "groupName">;
  icon: React.ElementType;
  textClassName?: string;
}> = [
  { key: "title", icon: BriefcaseBusiness },
  { key: "phone", icon: Phone, textClassName: "break-all" },
  { key: "email", icon: Mail, textClassName: "break-all" },
  { key: "address", icon: MapPin },
  { key: "link", icon: Link2, textClassName: "break-all" },
  { key: "description", icon: FileText, textClassName: "line-clamp-2" },
  { key: "groupName", icon: Users },
];

interface ContactDetailItem {
  key: keyof Pick<InspectorContact, "title" | "phone" | "email" | "address" | "link" | "description" | "groupName">;
  icon: React.ElementType;
  value: string;
  textClassName?: string;
}

const contactDetails = (contact: InspectorContact): React.ReactNode | undefined => {
  const details: ContactDetailItem[] = [];
  for (const { key, icon, textClassName } of CONTACT_DETAIL_FIELDS) {
    const rawValue = contact[key];
    if (typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value) continue;
    details.push({ key, icon, textClassName, value });
  }

  if (details.length === 0) {
    return undefined;
  }

  return details.map(({ key, icon: Icon, value, textClassName }) => (
    <CopyableDetailRow
      key={key}
      icon={Icon}
      value={value}
      textClassName={textClassName}
    />
  ));
};

const interfaceRow = (
  entity: InventoryEntityKey,
  addressesByInterfaceId: Map<string, Resource[]>,
  onEdit: OnEditRow,
  returnTo: string,
  t: Translate,
) => (iface: Resource) => (
  <InterfaceRow
    key={iface.id}
    entity={entity}
    iface={iface}
    addresses={addressesByInterfaceId.get(iface.id) ?? []}
    onEdit={onEdit}
    returnTo={returnTo}
    t={t}
  />
);

/**
 * Read-only master-detail interface row: the interface name keeps its inventory
 * deep-link (`linkScope="label"`), and a chevron toggle reveals the interface's
 * own IP addresses indented beneath it — mirroring the edit form's nested layout.
 * An interface with no IPs renders no chevron (nothing to expand).
 */
const InterfaceRow = ({ entity, iface, addresses, onEdit, returnTo, t }: {
  entity: InventoryEntityKey;
  iface: Resource;
  addresses: Resource[];
  onEdit: OnEditRow;
  returnTo: string;
  t: Translate;
}) => {
  const [expanded, setExpanded] = useState(false);
  const hasAddresses = addresses.length > 0;
  const secondary = [
    [iface.interfaceType, iface.mode].filter(Boolean).join(" · ") || undefined,
    iface.enabled != null
      ? iface.enabled === "false"
        ? t("disabled")
        : t("enabled")
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="border-b border-border/10 py-1 last:border-0">
      <div className="flex min-w-0 items-center gap-1">
        {hasAddresses ? (
          <Hint content={
              expanded
                ? t("connections.inspector.collapseInterfaceAddresses")
                : t("connections.inspector.expandInterfaceAddresses")
            }><button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:size-11"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t("connections.inspector.collapseInterfaceAddresses")
                : t("connections.inspector.expandInterfaceAddresses")
            }
          >
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button></Hint>
        ) : (
          <span className="inline-flex h-6 w-6 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <RelatedEntityRow
            icon={Network}
            label={iface.name}
            secondary1={secondary || undefined}
            href={inventoryResourceDetailHref(entity, iface.id, returnTo)}
            onActivate={onEdit ? () => onEdit(entity, iface.id) : undefined}
            linkScope="label"
            ariaLabel={`${iface.name}`}
          />
        </div>
        <CollectedPresenceIndicator presence={iface.collectedPresence} />
      </div>
      {hasAddresses && expanded && (
        <div className="ml-6 border-l border-border/20 pl-2 pointer-coarse:ml-11">
          {addresses.map((addr) => ipAddressRow(onEdit, returnTo, t)(addr))}
        </div>
      )}
    </div>
  );
};

const ipAddressRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (addr: Resource) => (
  <RelatedEntityRow
    key={addr.id}
    icon={Network}
    label={addr.prefix ?? addr.primaryIp ?? addr.name}
    secondary1={statusLabel(t, addr.status)}
    href={inventoryResourceDetailHref("IP Addresses", addr.id, returnTo)}
    onActivate={onEdit ? () => onEdit("IP Addresses", addr.id) : undefined}
  />
);

const deviceRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (d: Resource) => (
  <RelatedEntityRow
    key={d.id}
    icon={Server}
    label={d.name}
    secondary1={d.role ?? d.deviceType ?? undefined}
    secondary2={statusLabel(t, d.status)}
    href={inventoryResourceDetailHref("Devices", d.id, returnTo)}
    onActivate={onEdit ? () => onEdit("Devices", d.id) : undefined}
  />
);

const vmRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (vm: Resource) => (
  <RelatedEntityRow
    key={vm.id}
    icon={Cpu}
    label={vm.name}
    secondary1={vm.role ?? undefined}
    secondary2={statusLabel(t, vm.status)}
    href={inventoryResourceDetailHref("Virtual Machines", vm.id, returnTo)}
    onActivate={onEdit ? () => onEdit("Virtual Machines", vm.id) : undefined}
  />
);

const rackRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (rack: Resource) => (
  <RelatedEntityRow
    key={rack.id}
    icon={HardDrive}
    label={rack.name}
    secondary1={rack.role ?? undefined}
    secondary2={statusLabel(t, rack.status)}
    href={inventoryResourceDetailHref("Racks", rack.id, returnTo)}
    onActivate={onEdit ? () => onEdit("Racks", rack.id) : undefined}
  />
);

const locationRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (loc: Resource) => (
  <RelatedEntityRow
    key={loc.id}
    icon={MapIcon}
    label={loc.name}
    secondary1={statusLabel(t, loc.status)}
    href={inventoryResourceDetailHref("Locations", loc.id, returnTo)}
    onActivate={onEdit ? () => onEdit("Locations", loc.id) : undefined}
  />
);

const siteRow = (onEdit: OnEditRow, returnTo: string, t: Translate) => (site: Resource) => (
  <RelatedEntityRow
    key={site.id}
    icon={Building2}
    label={site.name}
    secondary1={site.region ?? undefined}
    secondary2={statusLabel(t, site.status)}
    href={inventoryResourceDetailHref("Sites", site.id, returnTo)}
    onActivate={onEdit ? () => onEdit("Sites", site.id) : undefined}
  />
);

function hostOverviewRows(host: ConnectionTarget, canRead: boolean, returnTo: string, t: Translate): DisplayRow[] {
  return HOST_OVERVIEW_FIELDS[host.targetKind].map((field) => {
    const raw = host[field.key];
    const value = typeof raw === "string" ? raw : "";
    const idRaw = field.idKey ? host[field.idKey] : undefined;
    const id = typeof idRaw === "string" ? idRaw : undefined;
    return {
      id: field.key, section: "overview", label: t(field.labelKey), help: inspectorFieldHelp(t, field.key),
      value, kind: "scalar", isEmpty: !value.trim(),
      href: canRead && field.relatedTab ? inventoryResourceDetailHref(field.relatedTab, id, returnTo) : null,
    };
  });
}

function hostPrimaryIpRow(detail: Resource, returnTo: string, t: Translate): DisplayRow {
  return {
    id: "primaryIp", section: "details", label: t("inventory.resources.fields.primaryIp"),
    help: inspectorFieldHelp(t, "primaryIp"), value: detail.primaryIp ?? "",
    mono: true, kind: "scalar", isEmpty: !detail.primaryIp,
    href: inventoryResourceDetailHref("IP Addresses", detail.primaryIp4Id ?? detail.primaryIp6Id, returnTo),
  };
}

/** One normalized inspector row (curated or generic), pre-split by emptiness. */
interface DisplayRow {
  id: string;
  section: HostCardFieldSection;
  icon?: React.ElementType;
  label: string;
  help?: string;
  value: string;
  /** "scalar" → single line (optionally linked); "textarea" → expandable text. */
  kind: "scalar" | "textarea";
  mono?: boolean;
  href?: string | null;
  isEmpty: boolean;
}

function renderDisplayRow(row: DisplayRow, t: Translate, showEmpty = false): React.ReactNode {
  if (row.kind === "textarea" && !row.isEmpty) {
    return <ExpandableTextRow key={row.id} icon={row.icon} label={row.label} help={row.help} value={row.value} t={t} />;
  }
  return (
    <InspectorFieldRow
      key={row.id}
      icon={row.icon}
      label={row.label}
      help={row.help}
      value={row.value}
      showEmpty={showEmpty}
      mono={row.mono}
      href={row.href}
      t={t}
    />
  );
}

/**
 * Metadata-driven detail rows showing the entity's FULL field set. Curated rows
 * (form-derived: resolved FK names, i18n labels, textarea handling) come from
 * {@link inventoryInspectorFields}; every remaining backend field (slug,
 * external_id, sync timestamps, tags, asns, custom fields, …) comes from
 * {@link genericInspectorRows} over the raw record, de-duplicated against the
 * curated keys via {@link curatedSnakeKeys}. Empty values are omitted; editing
 * the full field set remains the canonical inventory editor's responsibility.
 */
function useDetailRows({ entity, detail, raw, host, omitKeys, enabled, canRead, returnTo, t }: {
  entity: InventoryEntityKey | null;
  detail?: Resource;
  raw?: Record<string, unknown>;
  host: boolean;
  omitKeys?: ReadonlySet<keyof Resource>;
  enabled: boolean;
  canRead: boolean;
  returnTo: string;
  t: Translate;
}): DisplayRow[] {
  // Detail endpoints (`GET /:id`) return only FK ids for related fields, so the
  // curated `related` rows below resolve their display name from the cached
  // related-entity lists (shared cache, omits host-overview fields).
  const relatedNameById = useRelatedEntityNames(entity, omitKeys, enabled);
  const rawRelationRefs = useMemo(() => {
    if (!enabled || !raw) return [];
    const refs: { entity: InventoryEntityKey; id: string }[] = [];
    for (const [key, value] of Object.entries(raw)) {
      if (!key.endsWith("_id") || typeof value !== "string" || !UUID_RE.test(value)) continue;
      const related = fkEntityForRawKey(key);
      if (related) refs.push({ entity: related, id: value });
    }
    return refs;
  }, [enabled, raw]);
  const rawRelationLabels = useInventoryRelationLabels(rawRelationRefs);
  if (!enabled || !entity || !detail) return [];
  const rows: DisplayRow[] = [];

  if (!host && inventoryInspectorHasStatus(entity) && detail.status) {
    rows.push({
      id: "status",
      section: "details",
      icon: Info,
      label: t("connections.columns.status"),
      help: inspectorFieldHelp(t, "status"),
      value: inventoryResourceStatusLabel(t, detail.status),
      kind: "scalar",
      isEmpty: false,
    });
  }

  // Curated rows: resolved FK names + i18n labels + textarea handling.
  for (const field of inventoryInspectorFields(entity)) {
    if (omitKeys?.has(field.key)) continue;
    const rawValue = detail[field.key];
    const idRaw = field.idKey ? detail[field.idKey] : undefined;
    const idStr = typeof idRaw === "string" ? idRaw : undefined;
    let value =
      typeof rawValue === "string"
        ? rawValue
        : typeof rawValue === "number" || typeof rawValue === "boolean"
          ? String(rawValue)
          : field.key === "portMappings" && Array.isArray(rawValue)
            ? rawValue.join(", ")
            : "";
    // The detail carries only the FK id for related fields; resolve its display
    // name from the cached related-entity list so the row renders as a named
    // link instead of collapsing under "show empty fields".
    if (field.kind === "related" && value === "" && idStr) {
      value = relatedNameById.get(idStr) ?? t("connections.inspector.relatedNameUnavailable");
    }
    rows.push({
      id: field.key,
      section: "details",
      icon: host ? undefined : FIELD_ICONS[field.key] ?? (field.kind === "textarea" ? FileText : Info),
      label: t(field.label, { defaultValue: field.label }),
      help: inspectorFieldHelp(t, String(field.key)),
      value,
      kind: field.kind === "textarea" ? "textarea" : "scalar",
      href: canRead && field.kind === "related" ? inventoryResourceDetailHref(field.relatedTab, idStr, returnTo) : null,
       isEmpty: value.trim() === "" && !idStr,
    });
  }

  // Completeness rows: every remaining backend field, deduped against curated.
  if (raw) {
    const rendered = curatedSnakeKeys(entity, host);
    for (const row of genericInspectorRows(raw, rendered, (entity, id) => rawRelationLabels.get(inventoryRelationKey(entity, id)))) {
      rows.push({
        id: `raw:${row.key}`,
        section: "details",
        icon: host ? undefined : FIELD_ICONS[row.key as keyof Resource] ?? (row.kind === "longtext" ? FileText : Info),
        label: row.i18nKey ? t(row.i18nKey, { defaultValue: row.label }) : row.label,
        help: inspectorFieldHelp(t, row.key),
        value: row.value,
        kind: row.kind === "longtext" ? "textarea" : "scalar",
        href: canRead && row.kind === "link" ? inventoryResourceDetailHref(row.relatedTab, row.linkId, returnTo) : null,
        isEmpty: row.isEmpty,
      });
    }
  }

  return rows;
}

/**
 * Canonical NetBox `app_label.model` token for a contactable node, paired with
 * the target entity UUID from the SAME source so a VM never gets a device id (or
 * vice versa). Returns `undefined` for non-contactable nodes or when the entity
 * UUID is not yet resolved. For a host the device/VM split is taken from
 * `targetKind` (`virtual_machine` → `virtualization.virtualmachine` + `vmId`,
 * else `dcim.device` + `deviceId`); the bare host id is a last-resort fallback.
 */
function attachTarget(
  node: TreeNode,
): { objectType: string; objectId?: string } | undefined {
  if (node.type === "host") {
    const host = node.host;
    if (!host) return undefined;
    if (host.targetKind === "virtual_machine") {
      const objectId = host.vmId ?? host.id;
      return objectId ? { objectType: "virtualization.virtualmachine", objectId } : undefined;
    }
    const objectId = host.deviceId ?? host.id;
    return objectId ? { objectType: "dcim.device", objectId } : undefined;
  }
  const objectType = GROUP_OBJECT_TYPE[node.type];
  return objectType ? { objectType } : undefined;
}

/** Group node type → canonical NetBox content-type token (contactable types only). */
const GROUP_OBJECT_TYPE: Partial<Record<Exclude<TreeNodeType, "host">, string>> = {
  site: "dcim.site",
  region: "dcim.region",
  tenant: "tenancy.tenant",
  cluster: "virtualization.cluster",
};

/** The host FK UUID for a given group type, if the host carries it. */
function hostGroupFk(host: ConnectionTarget | undefined, type: Exclude<TreeNodeType, "host">): string | undefined {
  if (!host) return undefined;
  switch (type) {
    case "site": return host.siteId;
    case "region": return host.regionId;
    case "tenant": return host.tenantId;
    case "role": return host.roleId;
    case "platform": return host.platformId;
    case "deviceType": return host.deviceTypeId;
    case "cluster": return host.clusterId;
    default: return undefined;
  }
}

export default TreeNodeInspector;
