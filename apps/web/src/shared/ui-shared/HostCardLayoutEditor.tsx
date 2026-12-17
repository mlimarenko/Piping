import { useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Trash2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";
import FormSelect from "@/shared/ui-shared/FormSelect";
import FormField from "./FormField";
import { Hint } from "./Hint";
import ReorderControls from "./ReorderControls";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import {
  HOST_CARD_ACTION_LABELS,
  HOST_CARD_SECTION_LABELS,
  normalizeHostCardLayout,
  type HostCardFieldDefinition,
  type HostCardLayout,
  type HostCardSection,
} from "@/shared/settings/hostCardLayout";

function move<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
  const [item] = next.splice(from, 1);
  if (item === undefined) return next;
  next.splice(to, 0, item);
  return next;
}

export default function HostCardLayoutEditor({ value, onChange, disabled, fields }: {
  value: HostCardLayout;
  onChange: (next: HostCardLayout) => void;
  disabled?: boolean;
  fields: readonly HostCardFieldDefinition[];
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const titleId = useId();
  const actionList = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active?.matches('[role="switch"]') && actionList.current?.contains(active)) {
      active.closest("label")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [value.actions]);
  const text = (key: string, fallback: string) => t(`hostCardLayout.${key}`, { defaultValue: fallback });
  const layout = normalizeHostCardLayout(value);
  // Materialize implicit rules so moving one field cannot change another field's default location.
  const sections = layout.sections.map((section) => ({
    ...section,
    fields: [...section.fields, ...fields
      .filter((field) => field.section === section.id && !layout.sections.some((item) => item.fields.some((rule) => rule.id === field.id)))
      .map((field) => ({ id: field.id, visibility: "if-set" as const }))],
  }));
  const sectionName = (section: HostCardSection) => section.title || t(HOST_CARD_SECTION_LABELS[section.id as keyof typeof HOST_CARD_SECTION_LABELS] ?? section.id, { defaultValue: section.id });
  const updateSections = (next: HostCardSection[]) => onChange({ ...layout, sections: next });
  const fieldIds = new Set(fields.map((field) => field.id));
  const editableSections = sections.filter((section) => section.id.startsWith("custom:") || ["overview", "details", "custom-fields"].includes(section.id));
  const controls = (name: string, index: number, total: number, moveTo: (to: number) => void) => (
    <ReorderControls index={index} total={total} disabled={disabled}
      up={`${text("moveUp", "Move up")} ${name}`} down={`${text("moveDown", "Move down")} ${name}`}
      onMove={delta => moveTo(index + delta)} />
  );

  return <Tabs defaultValue="sections" className="min-w-0">
    <SectionTabs aria-label={text("editorTabs", "Layout editor")} items={[
      { value: "sections", label: text("sectionsAndFields", "Sections and fields") },
      { value: "actions", label: text("quickActions", "Quick actions") },
    ]} />
    <TabsContent value="sections" className="max-h-[50vh] min-w-0 overflow-y-auto">
    <section className="min-w-0 divide-y divide-border [overflow-wrap:anywhere]">
      {sections.map((section, index) => {
        const name = sectionName(section);
        const editable = editableSections.some((item) => item.id === section.id);
        const visibleRules = section.fields.filter((rule) => fieldIds.has(rule.id));
        return <Collapsible key={section.id} className="min-w-0 py-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-[1_1_12rem]">
              <SwitchRow label={name} aria-label={`${text("enableSection", "Enable section")} ${name}`}
                checked={section.enabled} disabled={disabled}
                onCheckedChange={(enabled) => updateSections(sections.map((item) => item.id === section.id ? { ...item, enabled } : item))} />
            </div>
            {editable && visibleRules.length > 0 && <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="group font-medium" aria-label={`${text("fields", "Fields")} ${name}`}>
                {text("fields", "Fields")} ({visibleRules.length}) <ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />
              </Button>
            </CollapsibleTrigger>}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              {controls(name, index, sections.length, (to) => updateSections(move(sections, index, to)))}
              {section.id.startsWith("custom:") && <Hint content={text("deleteSection", "Delete section")}>
                <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive"
                  disabled={disabled} aria-label={`${text("deleteSection", "Delete section")} ${name}`} onClick={() => {
                    const remaining = sections.filter((item) => item.id !== section.id);
                    updateSections(remaining.map((item) => ({ ...item, fields: [...item.fields, ...section.fields.filter((rule) => (fields.find((field) => field.id === rule.id)?.section ?? "custom-fields") === item.id)] })));
                  }}><Trash2 aria-hidden /></Button>
              </Hint>}
            </div>
          </div>
          {editable && visibleRules.length > 0 && <CollapsibleContent className="grid min-w-0 gap-3 py-2">
          {visibleRules.map((rule, ruleIndex) => {
            const field = fields.find((item) => item.id === rule.id)!;
            const setRules = (rules: typeof section.fields) => updateSections(sections.map((item) => item.id === section.id ? { ...item, fields: rules } : item));
            return <div key={rule.id} className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 flex-[1_1_8rem] text-sm font-medium">{field.label}</span>
              <FormSelect className="flex-[1_1_12rem]" aria-label={`${text("fieldSection", "Section")} ${field.label}`} value={section.id} disabled={disabled} options={editableSections.map((item) => ({ value: item.id, label: sectionName(item) }))} onValueChange={(destination) => updateSections(sections.map((item) => ({
                ...item,
                fields: [...item.fields.filter((entry) => entry.id !== rule.id), ...(item.id === destination ? [rule] : [])],
              })))} />
              <FormSelect className="flex-[1_1_9rem]" aria-label={`${text("visibility", "Visibility")} ${field.label}`} value={rule.visibility} disabled={disabled} options={[
                { value: "if-set", label: text("ifSet", "If set") },
                { value: "always", label: text("always", "Always") },
                { value: "hidden", label: text("hidden", "Hidden") },
              ]} onValueChange={(visibility) => setRules(section.fields.map((entry) => entry.id === rule.id ? { ...entry, visibility } : entry))} />
              {controls(field.label, ruleIndex, visibleRules.length, (to) => {
                const reordered = move(visibleRules, ruleIndex, to);
                let i = 0;
                setRules(section.fields.map((entry) => fieldIds.has(entry.id) ? reordered[i++] ?? entry : entry));
              })}
            </div>;
          })}
          </CollapsibleContent>}
        </Collapsible>;
      })}
      <div className="flex flex-wrap items-end gap-2 pt-2">
        <FormField className="flex-[1_1_12rem]" label={text("sectionName", "Section name")} htmlFor={titleId}>
          <Input id={titleId} value={title} disabled={disabled} onChange={(event) => setTitle(event.target.value)} />
        </FormField>
        <Button type="button" variant="outline" disabled={disabled || !title.trim()} onClick={() => {
          updateSections([...sections, { id: `custom:${crypto.randomUUID()}`, title: title.trim(), enabled: true, fields: [] }]);
          setTitle("");
        }}>{text("addSection", "Add section")}</Button>
      </div>
    </section>
    </TabsContent>
    <TabsContent value="actions" className="max-h-[50vh] overflow-y-auto">
    <section ref={actionList} className="min-w-0 divide-y divide-border">
      {[...layout.actions, ...Object.keys(HOST_CARD_ACTION_LABELS).filter((id) => !layout.actions.includes(id as (typeof layout.actions)[number]))].map((id, index) => {
        const name = t(HOST_CARD_ACTION_LABELS[id as keyof typeof HOST_CARD_ACTION_LABELS], { defaultValue: id });
        const enabled = layout.actions.includes(id as (typeof layout.actions)[number]);
        return <div key={id} className="flex flex-wrap items-center gap-x-2 py-1">
          <div className="min-w-0 flex-[1_1_12rem]">
            <SwitchRow label={name} aria-label={`${text("enableAction", "Enable action")} ${name}`}
              checked={enabled} disabled={disabled}
              onCheckedChange={(checked) => onChange({ ...layout, actions: checked ? [...layout.actions, id as (typeof layout.actions)[number]] : layout.actions.filter((action) => action !== id) })} />
          </div>
          {enabled && controls(name, index, layout.actions.length, (to) => onChange({ ...layout, actions: move(layout.actions, index, to) }))}
        </div>;
      })}
    </section>
    </TabsContent>
  </Tabs>;
}
