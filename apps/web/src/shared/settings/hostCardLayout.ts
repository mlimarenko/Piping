export const HOST_CARD_LAYOUT_KEYS = {
  device: "connections.inspector.device_layout",
  virtual_machine: "connections.inspector.vm_layout",
} as const;

export type HostCardKind = keyof typeof HOST_CARD_LAYOUT_KEYS;

export const HOST_CARD_SECTION_LABELS = {
  overview: "connections.inspector.placementAndRole",
  details: "connections.inspector.properties",
  "custom-fields": "customFields.entity.section",
  "config-context": "configContexts.rendered.section",
  interfaces: "connections.inspector.relations.networkInterfaces",
  "ip-addresses-other": "connections.inspector.relations.otherIpAddresses",
  contacts: "connections.inspector.relations.contacts",
  playbooks: "playbooks.inspector.title",
  metrics: "observability.selectedMetrics",
  activity: "connections.inspector.events",
} as const;

export const HOST_CARD_ACTION_LABELS = {
  comment: "hostCardLayout.comment",
  contacts: "connections.inspector.relations.contacts",
  interfaces: "connections.inspector.manageInterfaces",
  "local-context": "connections.inspector.editLocalContext",
} as const;

export type HostCardSectionId = keyof typeof HOST_CARD_SECTION_LABELS;
export type HostCardActionId = keyof typeof HOST_CARD_ACTION_LABELS;
export type HostCardFieldSection = "overview" | "details" | "custom-fields";
export type HostCardVisibility = "if-set" | "always" | "hidden";

export interface HostCardFieldDefinition {
  id: string;
  label: string;
  section: HostCardFieldSection;
}

export interface HostCardFieldRule {
  id: string;
  visibility: HostCardVisibility;
}

export interface HostCardSection {
  id: string;
  enabled: boolean;
  title?: string;
  fields: HostCardFieldRule[];
}

export interface HostCardLayout {
  sections: HostCardSection[];
  actions: HostCardActionId[];
}

const sectionIds = Object.keys(HOST_CARD_SECTION_LABELS) as HostCardSectionId[];
const customSectionId = /^custom:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const fieldId = /^(?:(?:custom|raw):)?[a-z][a-z0-9_-]{0,62}$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function isHostCardSectionId(id: string): id is HostCardSectionId {
  return Object.hasOwn(HOST_CARD_SECTION_LABELS, id);
}

export function isHostCardFieldSection(id: string): id is HostCardFieldSection {
  return id === "overview" || id === "details" || id === "custom-fields";
}

function defaultSection(id: HostCardSectionId): HostCardSection {
  return { id, enabled: true, fields: [] };
}

export const DEFAULT_HOST_CARD_LAYOUT: HostCardLayout = {
  sections: sectionIds.map(defaultSection),
  actions: ["comment", "contacts"],
};

export function normalizeHostCardLayout(value: unknown): HostCardLayout {
  const input = record(value);
  const sections: HostCardSection[] = [];
  const assigned = new Set<string>();
  const used = new Set<string>();
  if (Array.isArray(input?.sections)) {
    for (const raw of input.sections.slice(0, 40)) {
      const section = record(raw);
      if (!section || typeof section.id !== "string" || used.has(section.id)) continue;
      const id = section.id;
      const custom = customSectionId.test(id);
      if (!custom && !isHostCardSectionId(id)) continue;
      const title = custom && typeof section.title === "string" ? section.title.trim().slice(0, 100) : undefined;
      if (custom && !title) continue;
      const fields: HostCardFieldRule[] = [];
      if ((custom || isHostCardFieldSection(id)) && Array.isArray(section.fields)) {
        for (const raw of section.fields.slice(0, 256)) {
          const rule = record(raw);
          if (!rule || typeof rule.id !== "string" || !fieldId.test(rule.id) || assigned.has(rule.id)) continue;
          if (rule.visibility !== "if-set" && rule.visibility !== "always" && rule.visibility !== "hidden") continue;
          assigned.add(rule.id);
          fields.push({ id: rule.id, visibility: rule.visibility });
        }
      }
      used.add(id);
      sections.push({ id, enabled: section.enabled !== false, ...(title ? { title } : {}), fields });
    }
  }
  sections.push(...sectionIds.filter((id) => !used.has(id)).map(defaultSection));
  const actions = Array.isArray(input?.actions)
    ? [...new Set(input.actions.filter((id): id is HostCardActionId => typeof id === "string" && Object.hasOwn(HOST_CARD_ACTION_LABELS, id)))]
    : [...DEFAULT_HOST_CARD_LAYOUT.actions];
  return { sections, actions };
}

export function hostCardFieldsInSection<T extends { id: string; section: HostCardFieldSection }>(
  layout: HostCardLayout, section: HostCardSection, fields: readonly T[],
) {
  const byId = new Map(fields.map((field) => [field.id, field]));
  const assigned = new Set(layout.sections.flatMap((item) => item.fields.map((field) => field.id)));
  return [
    ...section.fields.flatMap((rule) => {
      const field = byId.get(rule.id);
      return field && rule.visibility !== "hidden" ? [{ field, visibility: rule.visibility }] : [];
    }),
    ...fields.filter((field) => field.section === section.id && !assigned.has(field.id))
      .map((field) => ({ field, visibility: "if-set" as const })),
  ];
}
