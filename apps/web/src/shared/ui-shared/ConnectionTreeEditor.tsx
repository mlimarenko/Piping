import { useTranslation } from "react-i18next";
import { useId, type ElementType } from "react";
import { Trash2, Plus, Terminal, Monitor, Globe, ClipboardList } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { Hint } from "./Hint";
import ReorderControls from "./ReorderControls";
import { TogglePill, TogglePillGroup } from "./TogglePill";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import { ALL_GROUPS, TREE_QUICK_ACCESS_PROTOCOLS, normalizeTreeConfig, type TreeGroupKey, type TreeQuickAccessConfig, type TreeQuickAccessProtocol } from "@/shared/settings/treeConfig";

const quickAccessIcons: Record<TreeQuickAccessProtocol, ElementType> = { ssh: Terminal, rdp: Monitor, vnc: Monitor, app: Globe, playbook: ClipboardList };
export function ConnectionTreeEditor({ value, onChange, disabled = false, autoOrder }: { value: unknown; onChange: (value: unknown) => void; disabled?: boolean; autoOrder?: TreeGroupKey[] }) {
  const id = useId();
  const { t } = useTranslation();
  const config = normalizeTreeConfig(value);
  const visibleOrder = config.mode === "custom" ? config.order : autoOrder;
  const available = ALL_GROUPS.filter((g) => !config.order.includes(g));
  const quickAccess = config.quickAccess;
  const updateQuickAccess = (patch: Partial<TreeQuickAccessConfig>) => onChange({ ...config, quickAccess: { ...quickAccess, ...patch } });
  const toggleProtocol = (protocol: TreeQuickAccessProtocol) => {
    const hasProtocol = quickAccess.protocols.includes(protocol);
    if (hasProtocol && quickAccess.protocols.length <= 1) return;
    updateQuickAccess({ protocols: hasProtocol ? quickAccess.protocols.filter((item) => item !== protocol) : [...quickAccess.protocols, protocol] });
  };
  const moveGroup = (index: number, delta: number) => {
    const order = [...config.order]; const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const item = order[index]; const other = order[target];
    if (item === undefined || other === undefined) return;
    order[index] = other; order[target] = item; onChange({ ...config, order });
  };
  return (
        <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
          <fieldset className="min-w-0">
            <legend className="mb-2 text-sm font-medium">
              {t("connections.treeSettings.mode")}
            </legend>
            <TogglePillGroup
              className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))]"
              options={[
                { value: "auto", label: t("connections.treeSettings.modeAuto"), disabled },
                { value: "custom", label: t("connections.treeSettings.modeCustom"), disabled },
              ]}
              value={config.mode}
              onValueChange={mode => {
                if (mode === config.mode) return;
                onChange({ ...config, mode, order: mode === "custom" && autoOrder !== undefined ? autoOrder : config.order });
              }}
            />
          </fieldset>

          {visibleOrder && <div>
            <p className="mb-2 text-sm font-medium">
              {t("connections.treeSettings.hierarchy")}
            </p>
            <div className="space-y-1 mb-2">
              {visibleOrder.length === 0 && (
                <div className="text-xs text-muted-foreground italic py-2 text-center">
                  {t("connections.treeSettings.empty")}
                </div>
              )}
              {visibleOrder.map((key, idx) => (
                <div
                  key={key}
                  className="flex min-w-0 flex-wrap items-center gap-2 border-b py-1 text-sm last:border-b-0"
                >
                  <span className="text-muted-foreground font-mono text-xs w-4">
                    {idx + 1}
                  </span>
                  <span id={`${id}-${key}`} className="min-w-0 flex-1 basis-[5rem]">
                    {t(`connections.treeSettings.groups.${key}`, key)}
                  </span>
                  {config.mode === "custom" && <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    <ReorderControls index={idx} total={config.order.length} disabled={disabled} descriptionId={`${id}-${key}`}
                      up={t("connections.treeSettings.moveUp")} down={t("connections.treeSettings.moveDown")}
                      onMove={delta => moveGroup(idx, delta)} />
                    <Hint content={t("connections.treeSettings.remove")}>
                      <Button type="button" variant="ghost" size="icon-sm" disabled={disabled}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => onChange({ ...config, order: config.order.filter((item) => item !== key) })}
                        aria-label={t("connections.treeSettings.remove")} aria-describedby={`${id}-${key}`}>
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </Hint>
                  </div>}
                </div>
              ))}
            </div>

            {config.mode === "custom" && available.length > 0 && (
              <SearchableSelect
                value=""
                disabled={disabled}
                onValueChange={(v) => onChange({ ...config, order: [...config.order, v] })}
                aria-label={t("connections.treeSettings.addLevel")}
                placeholder={t("connections.treeSettings.addLevel")}
                searchPlaceholder={t("search")}
                items={available.map((key) => ({
                  id: key,
                  label: t(`connections.treeSettings.groups.${key}`, key),
                  icon: Plus,
                }))}
              />
            )}
          </div>}

          <SwitchRow
            label={t("connections.treeSettings.includeUnknown")}
            disabled={disabled}
            checked={config.includeUnknown}
            onCheckedChange={(includeUnknown) => onChange({ ...config, includeUnknown })}
          />

          <div>
            <SwitchRow
              label={t("connections.treeSettings.quickAccess.title")}
              description={t("connections.treeSettings.quickAccess.description")}
              disabled={disabled}
              checked={quickAccess.enabled}
              onCheckedChange={(enabled) => updateQuickAccess({ enabled })}
            />

            <div className="space-y-3">
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
                  {t("connections.treeSettings.quickAccess.connectionPlacementLabel")}
                </legend>
                <TogglePillGroup
                  className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))]"
                  options={(["hover", "inspector"] as const).map(placement => ({
                    value: placement,
                    label: t(`connections.treeSettings.quickAccess.connectionPlacement.${placement}`),
                    disabled: disabled || !quickAccess.enabled,
                  }))}
                  value={quickAccess.connectionPlacement}
                  onValueChange={connectionPlacement => updateQuickAccess({ connectionPlacement })}
                />
              </fieldset>
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
                  {t("connections.treeSettings.quickAccess.protocolsLabel")}
                </legend>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,6rem),1fr))] gap-1.5">
                  {TREE_QUICK_ACCESS_PROTOCOLS.map((protocol) => {
                    const Icon = quickAccessIcons[protocol];
                    const selected = quickAccess.protocols.includes(protocol);
                    return (
                      <TogglePill
                        key={protocol}
                        shape="md"
                        active={selected}
                        icon={<Icon className="size-3.5" />}
                        className="gap-1 px-2"
                        onClick={() => toggleProtocol(protocol)}
                        disabled={disabled || !quickAccess.enabled || (selected && quickAccess.protocols.length === 1)}
                      >
                        {t(`connections.treeSettings.quickAccess.protocols.${protocol}`)}
                      </TogglePill>
                    );
                  })}
                </div>
              </fieldset>
            </div>
          </div>
        </div>

  );
}
