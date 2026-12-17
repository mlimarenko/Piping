import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/shared/ui-primitives/button";
import NestedEditorSection, {
  type PrimarySelection,
} from "@/shared/nested-editor/NestedEditorSection";
import {
  useNestedEditorTree,
  type LocalId,
  type NestedEditorTree,
  type SaveResult,
} from "@/shared/nested-editor/useNestedEditorTree";
import {
  descriptorsFromSpecs,
  type RelationSpec,
} from "@/shared/nested-editor/descriptorFromSpec";
import EntityCreateEditor from "@/shared/forms/EntityCreateEditor";
import { ipAddressDraftFamily } from "@/shared/forms/entityForm";
import type { EntityPickerOption } from "@/shared/forms/EntityPicker";
import {
  listAllResources,
  getResource,
  createResource,
  INVENTORY_MAX_PAGE_SIZE,
} from "@/features/inventory/api";
import { inventoryResourceOptions } from "@/features/inventory/resourceOptions";
import { relatedEntitiesForEntity } from "@/shared/forms/entityRelatedEntities";
import { relationshipsByTab } from "@/features/inventory/components/inventory/inventoryTypes";
import type { InventoryEntityKey, Resource } from "@/shared/api/types";
import { notify } from "@/shared/lib/notifications";
import { inventoryErrorMessage } from "@/features/inventory/inventoryErrors";

interface NestedEditorPanelProps {
  /** The root inventory entity (e.g. `Devices`, `Virtual Machines`). */
  entity: InventoryEntityKey;
  /** The root row's real id. */
  rootRealId: string;
  /** When true, every edit/add/delete affordance is hidden (view-only). */
  readOnly?: boolean;
  onDraftChange: (dirty: boolean, invalid: boolean) => void;
  /** Optional "mark primary IP" wiring, applied to the IP relation level only. */
  primarySelection?: PrimarySelection;
}

export interface NestedEditorPanelHandle {
  save: () => Promise<SaveResult>;
  hasPrimaryFamilyChange: (ip4?: string | null, ip6?: string | null) => boolean;
}

/** Collect every related entity the config row forms across these specs may
 *  need options for (FK pickers other than the implied parent FK). */
function relatedEntitiesForSpecs(specs: RelationSpec[]): InventoryEntityKey[] {
  const set = new Set<InventoryEntityKey>();
  const walk = (spec: RelationSpec) => {
    if (spec.rowForm.kind === "config") {
      for (const e of relatedEntitiesForEntity(spec.rowForm.entity)) set.add(e);
    }
    if (spec.child) walk(spec.child);
  };
  specs.forEach(walk);
  return [...set];
}

const NestedEditorPanel = forwardRef<NestedEditorPanelHandle, NestedEditorPanelProps>(
  function NestedEditorPanel(
    { entity, rootRealId, readOnly = false, onDraftChange, primarySelection },
    ref,
  ) {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const parentModule = useQuery({
      queryKey: ["inventory", "resources", "Modules", rootRealId],
      queryFn: () => getResource("Modules", rootRealId),
      enabled: entity === "Modules" && Boolean(rootRealId),
    });
    const parentDeviceId = parentModule.data?.deviceId;
    const specs = useMemo<RelationSpec[]>(() => {
      if (entity === "Modules" && !parentDeviceId) return [];
      return (relationshipsByTab[entity] ?? []).map(spec => ({
        ...spec,
        fixedFields: { ...spec.fixedFields, [spec.parentFkField]: rootRealId,
          ...(entity === "Devices" ? { deviceId: rootRealId }
            : entity === "Modules" && parentDeviceId ? { deviceId: parentDeviceId } : {}) },
        child: spec.child?.parentObjectType && (entity === "Devices" || entity === "Virtual Machines")
          ? { ...spec.child, hostFilter: entity === "Devices" ? { device_id: rootRealId } : { virtual_machine_id: rootRealId } }
          : spec.child,
      }));
    }, [entity, rootRealId, parentDeviceId]);

    const descriptors = useMemo(() => descriptorsFromSpecs(specs, t), [specs, t]);
    const ipSpecKeys = useMemo(() => {
      const keys = new Set<string>();
      const walk = (spec: RelationSpec) => {
        if (spec.rowForm.kind === "config" && spec.rowForm.entity === "IP Addresses") keys.add(spec.key);
        if (spec.child) walk(spec.child);
      };
      specs.forEach(walk);
      return keys;
    }, [specs]);
    const tree: NestedEditorTree = useNestedEditorTree({
      rootRealId,
      relations: descriptors,
      maxPageSize: INVENTORY_MAX_PAGE_SIZE,
    });
    // `loadRootRelation` is one of the tree's stable useCallback members, so it
    // can be the effect dependency instead of the whole freshly-built tree.
    const { loadRootRelation } = tree;

    // Eagerly load each top-level relation once the panel mounts for this root.
    useEffect(() => {
      if (!rootRealId) return;
      for (const desc of descriptors) {
        loadRootRelation(desc.key);
      }
    }, [rootRealId, descriptors, loadRootRelation]);

    // Related-entity option lists for the config row pickers. One query per
    // related entity, cached and shared with the rest of the app.
    const relatedEntities = useMemo(() => relatedEntitiesForSpecs(specs), [specs]);
    const optionQueries = useQueries({
      queries: relatedEntities.map((relEntity) => ({
        queryKey: ["inventory", "resources", relEntity, "nested-options"],
        queryFn: () => listAllResources(relEntity),
        staleTime: 30_000,
      })),
    });
    const optionsByEntity = useMemo(() => {
      const map = new Map<InventoryEntityKey, EntityPickerOption[]>();
      relatedEntities.forEach((relEntity, i) => {
        const rows = optionQueries[i]?.data ?? [];
        map.set(relEntity, inventoryResourceOptions(relEntity, rows));
      });
      return map;
    }, [relatedEntities, optionQueries]);
    const loadingByEntity = useMemo(() => {
      const map = new Map<InventoryEntityKey, boolean>();
      relatedEntities.forEach((relEntity, i) => {
        map.set(relEntity, optionQueries[i]?.isPending ?? false);
      });
      return map;
    }, [relatedEntities, optionQueries]);

    const loadOptions = (relEntity: InventoryEntityKey): EntityPickerOption[] =>
      optionsByEntity.get(relEntity) ?? [];
    const isOptionsLoading = (relEntity: InventoryEntityKey): boolean =>
      loadingByEntity.get(relEntity) ?? false;

    // Inline-create of a related entity from a row picker's "+". We remember which
    // node + field requested it, create through the same API the inventory page
    // uses, then write the new id back into that draft so it is auto-selected.
    const [createReq, setCreateReq] = useState<{
      entity: InventoryEntityKey;
      fieldKey: string;
      nodeLocalId: LocalId;
    } | null>(null);

    const createEntity = async (
      createKind: InventoryEntityKey,
      resource: Resource,
    ): Promise<Resource | null> => {
      try {
        const { id: _omit, ...payload } = resource;
        const created = await createResource(createKind, payload);
        void qc.invalidateQueries({ queryKey: ["inventory", "resources", createKind] });
        void qc.invalidateQueries({ queryKey: ["inventory", "resources", createKind, "nested-options"] });
        return created;
      } catch (err) {
        notify("error", inventoryErrorMessage(t, err, createKind));
        return null;
      }
    };

    const handleRequestCreate = (
      createKind: InventoryEntityKey,
      fieldKey: string,
      nodeLocalId: LocalId,
    ) => setCreateReq({ entity: createKind, fieldKey, nodeLocalId });

    const handleRootCreated = (resource: Resource) => {
      if (createReq) tree.patchDraft(createReq.nodeLocalId, createReq.fieldKey, resource.id);
      setCreateReq(null);
    };

    useEffect(() => {
      onDraftChange(tree.isDirty, tree.hasInvalid);
    }, [onDraftChange, tree.isDirty, tree.hasInvalid]);

    const runSave = useCallback(async () => {
      const result = await tree.save();
      const touched = new Set<InventoryEntityKey>();
      specs.forEach((spec) => {
        touched.add(spec.childEntity);
        if (spec.child) touched.add(spec.child.childEntity);
      });
      for (const e of touched) {
        void qc.invalidateQueries({ queryKey: ["inventory", "resources", e] });
      }
      if (!result.ok) {
        notify("error", t("nestedEditor.partialFailure", { count: result.failed.length }));
      }
      return result;
    }, [tree, specs, qc, t]);

    useImperativeHandle(
      ref,
      () => ({
        save: async () => {
          if (!tree.isDirty) return { ok: true, persisted: [], failed: [], blocked: [] };
          return runSave();
        },
        hasPrimaryFamilyChange: (ip4, ip6) => Object.values(tree.nodes).some(node => {
          if (!node.realId || (node.realId !== ip4 && node.realId !== ip6) ||
            node.status === "deleted" || !ipSpecKeys.has(node.specKey)) return false;
          const to = ipAddressDraftFamily(node.draft);
          return to !== null && to !== ipAddressDraftFamily(node.baseline);
        }),
      }),
      // runSave closes over the current tree; rebuild the handle when either changes.
      [ipSpecKeys, tree, runSave],
    );

    if (entity === "Modules" && parentModule.isPending) return <p role="status">{t("loading")}</p>;
    if (entity === "Modules" && !parentModule.data?.deviceId) return <div role="alert" className="flex flex-col gap-2">
      <p>{t("inventory.resources.form.loadFailed")}</p>
      <Button variant="outline" onClick={() => void parentModule.refetch()}>{t("retry")}</Button>
    </div>;
    if (specs.length === 0) return null;

    return (
      <div className="flex flex-col gap-4">
        {descriptors.map((desc, i) => {
          const spec = specs[i];
          if (!spec) return null;
          return (
            <NestedEditorSection
              key={desc.key}
              spec={spec}
              tree={tree}
              readOnly={readOnly}
              loadOptions={loadOptions}
              isOptionsLoading={isOptionsLoading}
              onRequestCreate={handleRequestCreate}
              primarySelection={primarySelection}
            />
          );
        })}

        {createReq && (
          <EntityCreateEditor
            open
            onOpenChange={(open) => { if (!open) setCreateReq(null); }}
            rootEntity={createReq.entity}
            createEntity={createEntity}
            loadOptions={loadOptions}
            isOptionsLoading={isOptionsLoading}
            onRootCreated={handleRootCreated}
          />
        )}
      </div>
    );
  },
);

export default NestedEditorPanel;
