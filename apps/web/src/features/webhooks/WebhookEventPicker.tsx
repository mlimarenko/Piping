import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Hint } from "@/shared/ui-shared/Hint";
import { ChevronDown } from "lucide-react";
import { TogglePill } from "@/shared/ui-shared/TogglePill";

import SearchInput from "@/shared/ui-shared/SearchInput";
import { Button } from "@/shared/ui-primitives/button";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import { cn } from "@/shared/lib/utils";
import type { WebhookEventCatalogItem } from "@/features/webhooks/api";
import {
  computeEventPresets,
  filterCatalog,
  groupCatalog,
  isBundleActive,
  toggleEventBundle,
  type EventPreset,
} from "@/features/webhooks/webhookEvents";

interface WebhookEventPickerProps {
  catalog: WebhookEventCatalogItem[];
  loading: boolean;
  value: string[];
  onChange: (next: string[]) => void;
}

/**
 * Catalog-driven event picker. Quick presets (all / per-action / per-group /
 * per-object) are computed from the runtime catalog, then a searchable grouped
 * checklist lets the user fine-tune individual events.
 *
 * The grouped checklist renders inline with collapsible groups, sharing the
 * editor's natural page scroll instead of introducing a second scroll owner.
 */
const WebhookEventPicker = ({ catalog, loading, value, onChange }: WebhookEventPickerProps) => {
  const { t } = useTranslation();
  const [term, setTerm] = useState("");
  const search = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => new Set(value), [value]);
  const presets = useMemo(() => computeEventPresets(catalog), [catalog]);
  const filtered = useMemo(() => filterCatalog(catalog, term), [catalog, term]);
  const groups = useMemo(() => groupCatalog(filtered), [filtered]);

  const presetLabel = (preset: EventPreset): string => {
    switch (preset.kind) {
      case "all":
        return t("webhooks.presets.all");
      case "action":
        return t("webhooks.presets.action", { action: preset.token });
      case "group":
        return t("webhooks.presets.group", { group: preset.token });
      case "object":
        return t("webhooks.presets.object", { object: preset.token });
    }
  };

  const toggleOne = (eventValue: string) => {
    onChange(toggleEventBundle([eventValue], value));
  };

  const toggleBundle = (values: string[]) => {
    onChange(toggleEventBundle(values, value));
  };

  const clearAll = () => {
    onChange([]);
    search.current?.focus();
  };

  return (
    <div className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {t("webhooks.events.selectedSummary", { count: value.length })}
        </span>
        {value.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="px-2 text-muted-foreground hover:text-foreground"
            onClick={clearAll}
          >
            {t("webhooks.events.clearAll")}
          </Button>
        )}
      </div>

      {presets.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-sm font-medium">{t("webhooks.presets.title")}</p>
          <div className="flex flex-wrap gap-1.5">
            {presets.map(preset => <TogglePill key={preset.id} shape="md" showCheck
              active={isBundleActive(preset.values, selected)} count={preset.values.length}
              onClick={() => toggleBundle(preset.values)}>
              {presetLabel(preset)}
            </TogglePill>)}
          </div>
        </div>
      )}

      <SearchInput
        ref={search}
        value={term}
        onValueChange={setTerm}
        placeholder={t("webhooks.events.searchPlaceholder")}
        className="h-9"
        clearLabel={t("webhooks.events.clearSearch")}
      />

      <div className="flex min-w-0 flex-col gap-2">
        {loading ? (
          <p className="px-1 py-6 text-center text-xs text-muted-foreground">{t("loading")}</p>
        ) : groups.length === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-muted-foreground">
            {t("webhooks.events.noMatches")}
          </p>
        ) : (
          groups.map((group) => (
            <EventGroupSection
              key={group.group}
              groupName={group.group}
              groupValues={group.values}
              objects={group.objects}
              selected={selected}
              onToggleOne={toggleOne}
              onToggleBundle={toggleBundle}
            />
          ))
        )}
      </div>
    </div>
  );
};

interface EventGroupSectionProps {
  groupName: string;
  groupValues: string[];
  objects: ReturnType<typeof groupCatalog>[number]["objects"];
  selected: Set<string>;
  onToggleOne: (value: string) => void;
  onToggleBundle: (values: string[]) => void;
}

const EventGroupSection = ({
  groupName,
  groupValues,
  objects,
  selected,
  onToggleOne,
  onToggleBundle,
}: EventGroupSectionProps) => {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const groupActive = isBundleActive(groupValues, selected);
  const selectedInGroup = groupValues.filter((v) => selected.has(v)).length;

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm"
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
          className="h-auto min-w-0 flex-auto flex-wrap justify-start gap-1 px-1 text-left"
        >
          <ChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
          <span className="min-w-0 whitespace-normal font-mono text-sm font-semibold text-foreground">{groupName}</span>
          {selectedInGroup > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {selectedInGroup}/{groupValues.length}
            </span>
          )}
        </Button>
        {groupValues.length > 1 && <TogglePill shape="md" active={groupActive}
          ariaLabel={t("webhooks.presets.group", { group: groupName })}
          onClick={() => onToggleBundle(groupValues)}>
          {t("webhooks.events.selectAllInGroup")}
        </TogglePill>}
      </div>

      {!collapsed && (
        <div className="space-y-2 pb-2">
          {objects.map((row) => {
            const rowValues = row.items.map((i) => i.value);
            const rowActive = isBundleActive(rowValues, selected);
            return (
              <div key={row.object} className="pl-1">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs text-muted-foreground">{row.object}</span>
                  {objects.length > 1 && rowValues.length > 1 && <TogglePill shape="md" active={rowActive}
                    ariaLabel={`${t("webhooks.events.allActions")}: ${groupName}.${row.object}`}
                    onClick={() => onToggleBundle(rowValues)}>
                    {t("webhooks.events.allActions")}
                  </TogglePill>}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  {row.items.map((item) => {
                    const checked = selected.has(item.value);
                    return (
                      <Hint key={item.value} content={item.value}><label
                        className="flex min-h-9 min-w-0 max-w-full cursor-pointer items-center gap-2 text-sm text-foreground max-md:min-h-[44px] pointer-coarse:min-h-[44px]"
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={() => onToggleOne(item.value)}
                          aria-label={item.value}
                        />
                        <span className="min-w-0 font-mono">{item.action}</span>
                      </label></Hint>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default WebhookEventPicker;
