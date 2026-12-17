import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  Bot,
  Database,
  KeyRound,
  LayoutDashboard,
  Loader2,
  Monitor,
  Palette,
  RotateCcw,
  Settings2,
  Trash2,
} from "lucide-react";

import { cn } from "@/shared/lib/utils";
import { notify } from "@/shared/lib/notifications";
import FormSection from "@/shared/ui-shared/FormSection";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SectionLinks from "@/shared/ui-shared/SectionLinks";
import SearchInput from "@/shared/ui-shared/SearchInput";
import PageState from "@/shared/ui-shared/PageState";
import EmptyState from "@/shared/ui-shared/EmptyState";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/shared/ui-primitives/dialog";
import {
  CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS,
  SERVER_SETTING_DEFINITIONS,
  SETTING_DEFINITIONS,
  normalizeConnectionsOpenInNewTabSetting,
  normalizeConnectionWindowDevice,
  DEFAULT_CONNECTION_WINDOW_DEVICE,
  type ConnectionsOpenInNewTabSettingValue,
  type SettingCategory,
  type SettingDefinition,
  ASSISTANT_API_KEY_DEFINITION,
} from "@/shared/settings/registry";
import {
  readBrowserLocalSetting,
  readConnectionWindowDevice,
  readSessionSetting,
  hasBrowserLocalSetting,
  hasConnectionWindowDevice,
  hasSessionSetting,
  removeBrowserLocalSetting,
  removeSessionSetting,
  writeBrowserLocalSetting,
  writeSessionSetting,
} from "@/shared/settings/local-cache";
import {
  SETTINGS_CATEGORY_ORDER,
  SETTINGS_CATEGORY_PARAM,
  SETTINGS_FOCUS_PARAM,
  adminSettingsCategoryHref,
  parseSettingsCategory,
  settingsCategoryLabelKey,
} from "@/shared/settings/navigation";
import {
  useAdminSettingDefaults,
  useSetting,
} from "@/shared/settings/hooks";
import {
  ASSISTANT_INSTANCE_SECRET_TARGET,
  clearSecretField,
  fetchSecretFieldStates,
  setSecretField,
  type SecretFieldStateDto,
  type SettingOverrideDto,
  type EffectiveSettingDto,
} from "@/shared/settings/api";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { getTauriInvoke, isPipingDesktopShell } from "@/app/desktop/runtime";
import { useConnectionWindowDevice } from "@/shared/settings/useConnectionWindowDevice";
import { INVENTORY_ORDERING_SETTING } from "@/shared/settings/inventoryOrdering";
import { InventoryOrderingSetting } from "./InventoryOrderingSetting";
import { ConnectionTreeEditor } from "@/shared/ui-shared/ConnectionTreeEditor";
import { SettingsDraft } from "./SettingsDraft";
import { settingValuesEqual, useSectionDraft } from "./SettingsDraftContext";
import { fetchEffectiveSetting, fetchAdminSettingDefaults } from "@/shared/settings/api";
import HostCardLayoutEditor from "@/shared/ui-shared/HostCardLayoutEditor";
import { HOST_CARD_LAYOUT_KEYS, normalizeHostCardLayout, type HostCardKind } from "@/shared/settings/hostCardLayout";
import { hostCardFieldDefinitions, useHostCardCustomFieldCatalog } from "@/features/connections/components/connections/hostCardFields";

interface SettingsCatalogProps {
  mode: "user" | "admin";
  className?: string;
  keys?: readonly string[];
  category?: SettingCategory;
  showHeader?: boolean;
  showSectionNav?: boolean;
}

const CATEGORY_ICON: Record<SettingCategory, LucideIcon> = {
  appearance: Palette,
  connections: Monitor,
  workspace: LayoutDashboard,
  assistant: Bot,
  data: Database,
};

function serializeOptionValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function selectValueForDefinition(definition: SettingDefinition, value: unknown): string {
  if (definition.key === "app.theme") {
    const mode =
      typeof value === "object" && value !== null && "mode" in value
        ? (value as { mode?: unknown }).mode
        : value;
    return typeof mode === "string" ? mode : "system";
  }
  if (definition.key === "app.language") {
    const lng =
      typeof value === "object" && value !== null && "lng" in value
        ? (value as { lng?: unknown }).lng
        : value;
    return typeof lng === "string" ? lng : "en";
  }
  return serializeOptionValue(value);
}

function settingValueFromSelect(definition: SettingDefinition, value: string): unknown {
  if (definition.key === "app.theme") return { mode: value };
  if (definition.key === "app.language") return { lng: value };
  const option = definition.options?.find((item) => serializeOptionValue(item.value) === value);
  return definition.normalize(option ? option.value : value);
}

function groupDefinitions(definitions: readonly SettingDefinition[]) {
  return SETTINGS_CATEGORY_ORDER.map((category) => ({
    category,
    items: definitions.filter((definition) => definition.category === category),
  })).filter((group) => group.items.length > 0);
}

const INHERIT_OPTION = "inherit";

function SelectSettingControl({
  definition,
  value,
  onChange,
  onInherit,
  disabled,
}: {
  definition: SettingDefinition;
  value: unknown;
  onChange: (value: unknown) => void;
  onInherit?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const currentValue = selectValueForDefinition(definition, value);

  return (
    <FormSelect
      value={currentValue}
      placeholder={definition.placeholderKey ? t(definition.placeholderKey) : undefined}
      aria-label={t(definition.titleKey)}
      disabled={disabled}
      onValueChange={next => {
        if (next === INHERIT_OPTION && onInherit) onInherit();
        else onChange(settingValueFromSelect(definition, next));
      }}
      options={[
        ...(onInherit ? [{ value: INHERIT_OPTION, label: t("settingsCatalog.inheritChoice") }] : []),
        ...(definition.options ?? []).map(option => ({ value: serializeOptionValue(option.value), label: t(option.labelKey) })),
      ]}
    />
  );
}

function ConnectionsOpenInNewTabControl({
  value,
  onChange,
  disabled,
}: {
  value: unknown;
  onChange: (value: ConnectionsOpenInNewTabSettingValue) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const normalized = normalizeConnectionsOpenInNewTabSetting(value);
  const effective = Object.fromEntries(CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS.map((protocol) =>
    [protocol, normalized.enabled || normalized.protocols[protocol]],
  )) as ConnectionsOpenInNewTabSettingValue["protocols"];
  const enabledCount = CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS.filter((protocol) => effective[protocol]).length;
  const updateProtocol = (protocol: (typeof CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS)[number], enabled: boolean) => {
    onChange({
      enabled: false,
      protocols: {
        ...effective,
        [protocol]: enabled,
      },
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <label className="flex min-h-[44px] w-fit max-w-full cursor-pointer items-center gap-[12px] text-sm font-medium [overflow-wrap:anywhere]">
        {t("settingsRegistry.connectionsOpenInNewTab.global")}
        <Checkbox
          aria-label={t("settingsRegistry.connectionsOpenInNewTab.global")}
          checked={enabledCount === 0 ? false : enabledCount === CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS.length ? true : "indeterminate"}
          disabled={disabled}
          onCheckedChange={(next) => onChange({
            enabled: false,
            protocols: { ssh: next === true, rdp: next === true, vnc: next === true },
          })}
        />
      </label>
      <div className="flex flex-wrap gap-x-3 gap-y-1 @sm:gap-x-6">
        {CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS.map((protocol) => (
          <SwitchRow key={protocol} label={protocol.toUpperCase()} checked={effective[protocol]}
            disabled={disabled} onCheckedChange={next => updateProtocol(protocol, next)} />
        ))}
      </div>
      <p className="text-xs leading-4 text-muted-foreground">
        {t(`settingsRegistry.connectionsOpenInNewTab.${enabledCount === 0 ? "none" : enabledCount === CONNECTION_OPEN_IN_NEW_TAB_PROTOCOLS.length ? "all" : "some"}`)}
      </p>
    </div>
  );
}

function JsonSettingControl({ definition, value, onSave, disabled }: {
  definition: SettingDefinition; value: unknown; onSave: (value: unknown) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const serialized = JSON.stringify(value ?? null, null, 2);
  const [draft, setDraft] = useState(serialized);
  let parsed: unknown;
  let valid = true;
  try { parsed = JSON.parse(draft); } catch { valid = false; }
  return <div className="flex flex-col gap-2">
    <Textarea aria-label={t(definition.titleKey)} aria-invalid={!valid} className="min-h-24 font-mono" value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} />
    <Button type="button" variant="outline" size="sm" className="self-start" disabled={disabled || !valid || draft === serialized} onClick={() => onSave(definition.normalize(parsed))}>{t("settingsCatalog.applyJson")}</Button>
  </div>;
}

function HostCardSettingControl({ kind, value, onSave, disabled }: {
  kind: HostCardKind; value: unknown; onSave: (value: unknown) => void; disabled?: boolean;
}) {
  const { t } = useTranslation();
  const catalog = useHostCardCustomFieldCatalog(kind);
  return <>
    {catalog.pending && <p role="status">{t("hostCardLayout.customFieldsLoading")}</p>}
    {catalog.failed && <div role="alert" className="flex flex-wrap items-center gap-2">
      <span>{t("hostCardLayout.customFieldsLoadFailed")}</span>
      <Button type="button" variant="outline" size="sm" onClick={() => void catalog.retry()}>{t("retry")}</Button>
    </div>}
    <HostCardLayoutEditor value={normalizeHostCardLayout(value)} onChange={onSave} disabled={disabled}
      fields={[...hostCardFieldDefinitions(kind, t), ...catalog.fields]} />
  </>;
}

function SettingValueEditor({ definition, value, onSave, disabled, readOnly }: {
  definition: SettingDefinition; value: unknown; onSave: (value: unknown) => void;
  disabled?: boolean; readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const inert = disabled || readOnly;
  if (definition.key === HOST_CARD_LAYOUT_KEYS.device || definition.key === HOST_CARD_LAYOUT_KEYS.virtual_machine) {
    const kind = definition.key === HOST_CARD_LAYOUT_KEYS.device ? "device" : "virtual_machine";
    return <HostCardSettingControl kind={kind} value={value} onSave={onSave} disabled={inert} />;
  }
  if (definition.key === INVENTORY_ORDERING_SETTING) return <InventoryOrderingSetting value={value} onChange={onSave} disabled={inert} />;
  if (definition.key === "connections.tree.config") return <ConnectionTreeEditor value={value} onChange={onSave} disabled={inert} />;
  if (definition.key === "connections.open_in_new_tab") return <ConnectionsOpenInNewTabControl value={value} onChange={onSave} disabled={inert} />;
  if (definition.control === "json") return <JsonSettingControl key={JSON.stringify(value ?? null)} definition={definition} value={value} onSave={onSave} disabled={Boolean(inert)} />;
  if (definition.control === "select") return <SelectSettingControl definition={definition} value={value} onChange={onSave} disabled={inert} />;
  if (definition.control === "boolean") return <SwitchRow label={t(definition.titleKey)} description={t(definition.descriptionKey)}
    checked={Boolean(value)} onCheckedChange={onSave} disabled={inert} />;
  return <Input aria-label={t(definition.titleKey)} type={definition.control === "number" ? "number" : "text"}
    value={typeof value === "string" || typeof value === "number" ? value : ""} disabled={inert}
    onChange={(event) => onSave(definition.control === "number" ? Number(event.target.value) : event.target.value)} />;
}

function SettingRowShell({
  definition,
  children,
  onReset,
  resetDisabled,
  busy,
  inherited,
  resetLabel,
}: {
  definition: SettingDefinition;
  children: React.ReactNode;
  onReset?: () => void;
  resetDisabled?: boolean;
  busy?: boolean;
  inherited?: boolean;
  resetLabel?: "user" | "admin" | "device";
}) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const focusKey = params.get(SETTINGS_FOCUS_PARAM);
  const rowRef = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);
  const labelId = useId();
  const descriptionId = useId();
  const selfLabelled = definition.control === "boolean";
  const wideControl = selfLabelled || definition.control === "json" || definition.key === "connections.open_in_new_tab";

  // A search destination names the row with `?setting=`; reveal it without
  // changing router state. The control may still be disabled while its value
  // loads, so this runs after each render until the focus sticks. Unknown keys
  // match no row. `revealed` stops the effect from stealing focus again.
  useEffect(() => {
    if (focusKey !== definition.key) {
      revealed.current = false;
      return;
    }
    if (revealed.current) return;
    const row = rowRef.current;
    if (!row) return;
    row.scrollIntoView?.({ block: "center" });
    const control = row.querySelector<HTMLElement>("input, select, textarea, button, [tabindex]");
    control?.focus();
    revealed.current = document.activeElement === control;
  });

  return (
    <div ref={rowRef} role="group" aria-label={selfLabelled ? t(definition.titleKey) : undefined}
      aria-labelledby={selfLabelled ? undefined : labelId} aria-describedby={selfLabelled ? undefined : descriptionId}
      aria-busy={busy}
      className="@container/setting min-w-0 border-b border-border py-3 first:pt-0 last:border-b-0 last:pb-0">
      <div className={cn("flex max-w-3xl flex-col gap-3 [overflow-wrap:anywhere]",
        !wideControl && "@[37.5rem]/setting:grid @[37.5rem]/setting:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] @[37.5rem]/setting:items-start")}>
        {!selfLabelled && <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <p id={labelId} className="text-sm font-semibold text-foreground">
                {t(definition.titleKey, definition.key === INVENTORY_ORDERING_SETTING ? { defaultValue: "Inventory display order" } : undefined)}
            </p>
            {busy && <Loader2 className="size-3 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />}
          </div>
          <p id={descriptionId} className="text-sm text-muted-foreground">
            {t(definition.descriptionKey, definition.key === INVENTORY_ORDERING_SETTING ? { defaultValue: "Choose the order of connection targets." } : undefined)}
          </p>
        </div>}

        <div
          className={cn(
            "flex min-w-0 flex-col gap-2",
            wideControl ? "w-full" : "w-full max-w-sm",
          )}
        >
          {children}
          {inherited && <p className="text-xs text-muted-foreground">{t("settingsCatalog.inherited")}</p>}
          {onReset && (
            <div className="flex justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-8 max-w-full gap-1 whitespace-normal py-1 text-start"
                disabled={busy || resetDisabled}
                onClick={onReset}
              >
                <RotateCcw className="h-3 w-3" />
                {t(`settingsCatalog.reset${resetLabel === "user" ? "User" : resetLabel === "device" ? "Device" : "Admin"}`)}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ServerUserSettingRow({ definition }: { definition: SettingDefinition }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const offersInherit = definition.inheritChoice && definition.control === "select";
  const setting = useSetting<unknown>(definition.key, definition.defaultValue, {
    normalize: definition.normalize, staleTime: offersInherit ? 0 : undefined,
  });
  const key = ["settings", "effective", definition.key];
  // The optimistic user write has a client timestamp, not the server's updated_at.
  // Compare the actual effective and override state instead of that synthetic timestamp.
  const state = (item: EffectiveSettingDto | undefined) => item && ({
    key: item.key, source: item.source, value: item.value,
    user_value: item.user_value, instance_value: item.instance_value,
  });
  const draft = useSectionDraft(definition.key, {
    snapshot: () => state(qc.getQueryData<EffectiveSettingDto>(key)),
    fresh: async () => state(await fetchEffectiveSetting(definition.key)),
    save: (value) => setting.setValue(definition.normalize(value)),
    reset: () => setting.resetValue(),
  }, offersInherit && !setting.hasUserOverride ? INHERIT_OPTION : setting.value);
  const raw = qc.getQueryData<{ instance_value?: unknown }>(key);
  if (offersInherit) {
    const effectiveOption = definition.options?.find(option => settingValuesEqual(option.value, setting.value));
    const effectiveSource = setting.source === "instance" || setting.source === "user" ? setting.source : "default";
    return <SettingRowShell definition={definition} busy={setting.isFetching}>
      <SelectSettingControl definition={definition} value={draft.value} disabled={!setting.isConfirmed || setting.isError || draft.pending}
        onChange={draft.change} onInherit={() => {
          if (setting.hasUserOverride) draft.reset(INHERIT_OPTION);
          else draft.change(INHERIT_OPTION);
        }} />
      {setting.isConfirmed && !setting.isError && effectiveOption ? <p className="text-xs text-muted-foreground" aria-live="polite">
        {t("settingsCatalog.effectiveChoice", { value: t(effectiveOption.labelKey), source: t(`settingsCatalog.effectiveSource.${effectiveSource}`) })}
      </p> : !setting.isFetching && <p role="status" className="text-xs text-muted-foreground">{t("settingsCatalog.effectiveUnavailable")}</p>}
    </SettingRowShell>;
  }
  return <SettingRowShell definition={definition} busy={setting.isFetching} inherited={setting.source === "instance"}
    onReset={setting.hasUserOverride ? () => draft.reset(definition.normalize(raw?.instance_value ?? definition.defaultValue)) : undefined}
    resetLabel="user" resetDisabled={draft.pending}>
    <SettingValueEditor definition={definition} value={draft.value} onSave={draft.change} disabled={setting.isLoading || draft.pending} />
  </SettingRowShell>;
}

function readLocalValue(definition: SettingDefinition): unknown {
  if (definition.persistence === "browser") {
    return readBrowserLocalSetting(definition.key, definition.defaultValue, definition.normalize);
  }
  return readSessionSetting(definition.key, definition.defaultValue, definition.normalize);
}

function writeLocalValue(definition: SettingDefinition, value: unknown): void {
  if (definition.persistence === "browser") {
    writeBrowserLocalSetting(definition.key, value, definition.normalize);
    return;
  }
  writeSessionSetting(definition.key, value, definition.normalize);
}

function removeLocalValue(definition: SettingDefinition): void {
  if (definition.persistence === "browser") {
    removeBrowserLocalSetting(definition.key);
    return;
  }
  removeSessionSetting(definition.key);
}

function LocalUserSettingRow({ definition }: { definition: SettingDefinition }) {
  const [value, setValue] = useState(() => readLocalValue(definition));
  const draft = useSectionDraft(definition.key, {
    snapshot: () => readLocalValue(definition), fresh: () => Promise.resolve(readLocalValue(definition)),
    save: (next) => { writeLocalValue(definition, next); const saved = readLocalValue(definition); setValue(saved); return Promise.resolve(settingValuesEqual(saved, definition.normalize(next))); },
    reset: () => { removeLocalValue(definition); const saved = readLocalValue(definition); setValue(saved); return Promise.resolve(settingValuesEqual(saved, definition.defaultValue)); },
  }, value);
  const hasOverride = definition.persistence === "browser" ? hasBrowserLocalSetting(definition.key) : hasSessionSetting(definition.key);
  return <SettingRowShell definition={definition} onReset={hasOverride ? () => draft.reset(definition.defaultValue) : undefined} resetLabel="device" busy={draft.pending}>
    <SettingValueEditor definition={definition} value={draft.value} onSave={draft.change} disabled={draft.pending} />
  </SettingRowShell>;
}

function ConnectionWindowDeviceRow({ definition }: { definition: SettingDefinition }) {
  const { t } = useTranslation();
  const { value: stored, save, reset, userId } = useConnectionWindowDevice();
  const read = () => userId ? readConnectionWindowDevice(userId, DEFAULT_CONNECTION_WINDOW_DEVICE, normalizeConnectionWindowDevice) : DEFAULT_CONNECTION_WINDOW_DEVICE;
  const draft = useSectionDraft(definition.key, {
    snapshot: read, fresh: () => Promise.resolve(read()),
    save: (next) => { if (!userId) return Promise.resolve(false); const normalized = normalizeConnectionWindowDevice(next); save(normalized); return Promise.resolve(settingValuesEqual(read(), normalized)); },
    reset: () => { if (!userId) return Promise.resolve(false); reset(); return Promise.resolve(settingValuesEqual(read(), DEFAULT_CONNECTION_WINDOW_DEVICE)); },
  }, stored);
  const value = normalizeConnectionWindowDevice(draft.value);
  const desktop = isPipingDesktopShell();
  const monitors = useQuery({
    queryKey: ["connection-window", "monitors"], enabled: desktop,
    queryFn: async () => {
      const invoke = getTauriInvoke();
      if (!invoke) throw new Error("Desktop monitor inventory unavailable");
      const result = await invoke("connection_monitors");
      if (!Array.isArray(result)) throw new Error("Invalid monitor inventory");
      return result.flatMap((item: unknown) => {
        if (typeof item !== "object" || item === null || !("id" in item) || !("name" in item)) return [];
        const { id, name } = item;
        return typeof id === "string" && id.length <= 256 && typeof name === "string" ? [{ id, name }] : [];
      });
    }, retry: false,
  });
  const selectedMonitor = monitors.data?.some((item) => item.id === value.monitorId) ? value.monitorId : null;
  return <SettingRowShell definition={definition} onReset={userId && hasConnectionWindowDevice(userId) ? () => draft.reset(DEFAULT_CONNECTION_WINDOW_DEVICE) : undefined} resetLabel="device" resetDisabled={draft.pending}>
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t(desktop ? "settingsRegistry.connectionWindowDevice.desktop" : "settingsRegistry.connectionWindowDevice.browser")}</p>
      <FormSelect label={t("settingsRegistry.connectionWindowDevice.layout")} value={`${value.layout.columns}x${value.layout.rows}`} disabled={!desktop || !userId || draft.pending}
        options={[{ value: "1x1", label: "1 × 1" }, { value: "3x2", label: "3 × 2" }, { value: "2x3", label: "2 × 3" }]}
        onValueChange={(next) => { const layout = next === "3x2" ? { columns: 3, rows: 2 } : next === "2x3" ? { columns: 2, rows: 3 } : { columns: 1, rows: 1 }; draft.change({ ...value, layout }); }} />
      {desktop && <>
        <FormSelect label={t("settingsRegistry.connectionWindowDevice.monitor")} value={selectedMonitor ?? "current"} disabled={!userId || monitors.isLoading || draft.pending}
          options={[{ value: "current", label: t("settingsRegistry.connectionWindowDevice.current") }, ...(monitors.data ?? []).map((item) => ({ value: item.id, label: item.name }))]}
          onValueChange={(next) => draft.change({ ...value, monitorId: next === "current" ? null : next })} />
        {monitors.isError && <p role="alert" className="text-xs text-destructive">{t("settingsRegistry.connectionWindowDevice.monitorError")}</p>}
        {value.monitorId && !selectedMonitor && !monitors.isLoading && <p className="text-xs text-muted-foreground">{t("settingsRegistry.connectionWindowDevice.monitorMissing")}</p>}
        <div className="flex gap-2">{(["x", "y"] as const).map((axis) => <label key={axis} className="min-w-0 flex-1 text-xs">{axis.toUpperCase()}
          <Input type="number" value={value[axis] ?? ""} disabled={!userId || draft.pending || value.layout.rows * value.layout.columns > 1}
            onChange={(event) => draft.change({ ...value, [axis]: event.target.value === "" ? null : Number(event.target.value) })} />
        </label>)}</div>
      </>}
    </div>
  </SettingRowShell>;
}

function UserSettingRow({ definition }: { definition: SettingDefinition }) {
  if (definition.key === "connections.window.device") return <ConnectionWindowDeviceRow definition={definition} />;
  if (definition.persistence === "server") return <ServerUserSettingRow definition={definition} />;
  return <LocalUserSettingRow definition={definition} />;
}

function AdminSettingRow({ definition, override, mutations }: {
  definition: SettingDefinition;
  override: SettingOverrideDto | undefined;
  mutations: Pick<ReturnType<typeof useAdminSettingDefaults>, "upsertDefaultAsync" | "deleteDefaultAsync">;
}) {
  const { can } = usePermissions();
  const canUpdate = can("UPDATE", "SETTINGS", "entry");
  const value = override ? definition.normalize(override.value) : definition.defaultValue;
  const snapshot = () => override ?? null;
  const draft = useSectionDraft(definition.key, {
    snapshot,
    fresh: async () => (await fetchAdminSettingDefaults()).find((item) => item.key === definition.key) ?? null,
    save: async (next) => {
      // Re-check at submit: the dialog/draft can outlive an entry revocation.
      if (!canUpdate) return false;
      await mutations.upsertDefaultAsync({ key: definition.key, value: definition.normalize(next) });
      return true;
    },
    reset: async () => {
      if (!canUpdate) return false;
      await mutations.deleteDefaultAsync(definition.key);
      return true;
    },
  }, value);
  return <SettingRowShell definition={definition}
    onReset={canUpdate && override ? () => draft.reset(definition.defaultValue) : undefined} resetLabel="admin" resetDisabled={draft.pending} busy={draft.pending}>
    <SettingValueEditor definition={definition} value={draft.value} onSave={draft.change} disabled={draft.pending} readOnly={!canUpdate} />
  </SettingRowShell>;
}

function AdminAssistantApiKeyRow() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  // Same entry Update × Settings decision as AdminSettingRow: without it the
  // secret Set/Clear affordances are hidden and only the configured/missing state shows.
  const canUpdate = can("UPDATE", "SETTINGS", "entry");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const queryKey = [
    "secret-fields",
    ASSISTANT_INSTANCE_SECRET_TARGET.consumerType,
    ASSISTANT_INSTANCE_SECRET_TARGET.consumerId,
  ] as const;
  const stateQuery = useQuery({
    queryKey,
    queryFn: () =>
      fetchSecretFieldStates(
        ASSISTANT_INSTANCE_SECRET_TARGET.consumerType,
        ASSISTANT_INSTANCE_SECRET_TARGET.consumerId,
      ),
    staleTime: 30_000,
  });

  const secretState = stateQuery.data?.find(
    (item: SecretFieldStateDto) => item.field_key === ASSISTANT_INSTANCE_SECRET_TARGET.fieldKey,
  );
  const hasValue = secretState?.has_value ?? false;
  const busy = stateQuery.isFetching;
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey: ["assistant"] });
  };
  const saveSecret = useMutation({
    mutationFn: (value: string) => setSecretField(ASSISTANT_INSTANCE_SECRET_TARGET, value),
    onSuccess: () => {
      setEditing(false);
      setDraft("");
      invalidate();
      notify("success", t("settingsCatalog.saved"));
    },
    onError: () => notify("error", t("settingsCatalog.secretSaveFailed")),
  });
  const clearSecret = useMutation({
    mutationFn: () => clearSecretField(ASSISTANT_INSTANCE_SECRET_TARGET),
    onSuccess: () => {
      setDraft("");
      invalidate();
      notify("success", t("settingsCatalog.resetDone"));
    },
    onError: () => notify("error", t("settingsCatalog.secretClearFailed")),
  });
  const isSaving = saveSecret.isPending || clearSecret.isPending;
  const trimmedDraft = draft.trim();

  return (
    <SettingRowShell
      definition={ASSISTANT_API_KEY_DEFINITION}
      busy={busy || isSaving}
    >
      <div className="space-y-2">
        {canUpdate && stateQuery.isSuccess && (
          <div className="flex flex-wrap gap-2">
            <Dialog open={editing} onOpenChange={(open) => {
              if (isSaving) return;
              setDraft("");
              setEditing(open);
            }}>
              <DialogTrigger asChild>
                <Button type="button" size="sm" variant="outline" disabled={isSaving}>
                  <KeyRound aria-hidden="true" className="size-3.5" />
                  {t(hasValue ? "settingsCatalog.replaceKey" : "settingsCatalog.setKey")}
                </Button>
              </DialogTrigger>
              <DialogContent closeDisabled={isSaving} description={t(ASSISTANT_API_KEY_DEFINITION.descriptionKey)}>
                <DialogHeader><DialogTitle>{t(ASSISTANT_API_KEY_DEFINITION.titleKey)}</DialogTitle></DialogHeader>
                <form autoComplete="off" className="grid gap-4" onSubmit={(event) => {
                  event.preventDefault();
                  if (canUpdate && !isSaving && trimmedDraft) saveSecret.mutate(trimmedDraft);
                }}>
                  <Input name="assistant-api-key" type="password" autoComplete="new-password" spellCheck={false}
                    aria-label={t(ASSISTANT_API_KEY_DEFINITION.titleKey)} placeholder={t("settingsRegistry.assistantApiKey.placeholder")}
                    value={draft} onChange={(event) => setDraft(event.target.value)} disabled={isSaving} />
                  <DialogFooter>
                    <DialogClose asChild><Button type="button" variant="outline" disabled={isSaving}>{t("cancel")}</Button></DialogClose>
                    <Button type="submit" disabled={isSaving || !trimmedDraft}>{t("save")}</Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 gap-1 text-destructive hover:text-destructive"
              disabled={isSaving || !hasValue}
              onClick={() => {
                if (!canUpdate) return;
                clearSecret.mutate();
              }}
            >
              {clearSecret.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              {t("settingsCatalog.clearSecret")}
            </Button>
          </div>
        )}
        <p role="status" className="text-xs leading-5 text-muted-foreground">
          {t(stateQuery.isError ? "managedSecret.stateFailed" : stateQuery.isPending ? "loading"
            : hasValue ? "settingsRegistry.assistantApiKey.configured" : "settingsRegistry.assistantApiKey.missing")}
        </p>
        {stateQuery.isError && <Button type="button" size="sm" variant="outline" onClick={() => void stateQuery.refetch()}>{t("retry")}</Button>}
      </div>
    </SettingRowShell>
  );
}

interface SettingsGroupModel {
  category: SettingCategory;
  items: SettingDefinition[];
}

function SettingsSectionNav({
  groups,
  activeCategory,
  location,
  showCounts,
}: {
  groups: readonly SettingsGroupModel[];
  activeCategory: SettingCategory;
  location: { pathname: string; search: string; hash: string };
  showCounts: boolean;
}) {
  const { t } = useTranslation();
  const items = groups.map((group) => {
    const categoryLabel = t(settingsCategoryLabelKey(group.category));
    return {
      value: group.category,
      icon: CATEGORY_ICON[group.category],
      label: categoryLabel,
      badge: showCounts ? `(${group.items.length})` : undefined,
      to: adminSettingsCategoryHref(group.category, location),
    };
  });

  return (
    <SectionLinks items={items} activeValue={activeCategory} label={t("settingsCatalog.sections")} />
  );
}

function SettingsGroup({
  group,
  children,
}: {
  group: SettingsGroupModel;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const CategoryIcon = CATEGORY_ICON[group.category];

  return (
    <FormSection
      title={<span className="flex items-center gap-2"><CategoryIcon className="size-4 text-muted-foreground" aria-hidden="true" />{t(settingsCategoryLabelKey(group.category))}</span>}
      contentClassName="flex flex-col"
    >
      {children}
    </FormSection>
  );
}

export default function SettingsCatalog({
  mode,
  className,
  keys,
  category,
  showHeader = mode === "user",
  showSectionNav = true,
}: SettingsCatalogProps) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const clearSearch = () => {
    setSearch("");
    searchRef.current?.focus();
  };
  const [dirty, setDirty] = useState(false);
  const location = useLocation();
  const keyFilter = useMemo(() => (keys ? new Set(keys) : null), [keys]);
  const definitions = mode === "admin" ? [ASSISTANT_API_KEY_DEFINITION, ...SERVER_SETTING_DEFINITIONS] : SETTING_DEFINITIONS;
  const searchTerm = search.trim().toLocaleLowerCase();
  const groups = groupDefinitions(definitions.filter((definition) =>
    !definition.internal && (mode === "admin" || definition.visibility !== "admin") &&
    (!category || definition.category === category) && (!keyFilter || keyFilter.has(definition.key)),
  )).map((group) => ({
    ...group,
    items: searchTerm ? group.items.filter((definition) => [t(definition.titleKey), t(definition.descriptionKey)]
      .some((text) => text.toLocaleLowerCase().includes(searchTerm))) : group.items,
  }));
  const selectedCategory = parseSettingsCategory(params.get(SETTINGS_CATEGORY_PARAM));
  const activeGroup =
    groups.find((group) => group.category === selectedCategory) ?? groups[0];
  const adminSettings = useAdminSettingDefaults({ enabled: mode === "admin" });
  const defaultsByKey = useMemo(() => {
    const map = new Map<string, SettingOverrideDto>();
    for (const item of adminSettings.data ?? []) map.set(item.key, item);
    return map;
  }, [adminSettings.data]);

  return (
    <div className={cn("flex min-w-0 flex-col gap-4", className)}>
      {showHeader && (
        <header className="flex min-w-0 flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="flex items-center gap-2 text-base font-semibold"><Settings2 className="size-4 text-primary" />{t(mode === "admin" ? "settingsCatalog.adminTitle" : "settingsCatalog.userTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t(mode === "admin" ? "settingsCatalog.adminDescription" : "settingsCatalog.userDescription")}</p>
          </div>
        </header>
      )}

      <div className="flex min-w-0 flex-col gap-4">
        <form role="search" aria-label={t("settingsCatalog.search")} autoComplete="off" onSubmit={(event) => event.preventDefault()}>
          <SearchInput ref={searchRef} role="searchbox" name="settings-search" inputMode="search" autoComplete="off"
            value={search} onValueChange={setSearch} disabled={dirty}
            placeholder={t("settingsCatalog.search")} />
        </form>
        {mode === "admin" && adminSettings.isError && (
          <div role="alert">
            <EmptyState
              icon={AlertTriangle}
              title={t("error")}
              actionLabel={t("retry")}
              actionIcon={RotateCcw}
              onAction={() => { void adminSettings.refetch(); }}
            />
          </div>
        )}
        {mode === "admin" && adminSettings.isLoading ? (
          <PageState kind="loading" title={t("loading")} />
        ) : mode === "admin" && adminSettings.isError && adminSettings.data === undefined ? null
        : activeGroup ? (
          <>
            {showSectionNav && (
              <SettingsSectionNav
                groups={groups}
                activeCategory={activeGroup.category}
                location={location}
                showCounts={Boolean(searchTerm)}
              />
            )}
            {activeGroup.items.length === 0 ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <p role="status" className="text-sm">{t(groups.some((group) => group.items.length) ? "settingsCatalog.matchesElsewhere" : "noResults")}</p>
                <Button type="button" variant="outline" size="sm" onClick={clearSearch}>{t("settingsCatalog.clearSearch")}</Button>
              </div>
            ) : <SettingsDraft key={activeGroup.category} onDirtyChange={setDirty}><SettingsGroup group={activeGroup}>
              {activeGroup.items.map((definition) =>
                definition.key === ASSISTANT_API_KEY_DEFINITION.key ? <AdminAssistantApiKeyRow key={definition.key} /> : mode === "admin" ? (
                  <AdminSettingRow
                    key={definition.key}
                    definition={definition}
                    override={defaultsByKey.get(definition.key)}
                    mutations={adminSettings}
                  />
                ) : (
                  <UserSettingRow key={definition.key} definition={definition} />
                ),
              )}
            </SettingsGroup></SettingsDraft>}
          </>
        ) : (
          <EmptyState icon={Settings2} title={t("settingsCatalog.empty")} />
        )}
      </div>
    </div>
  );
}
