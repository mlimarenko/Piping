import type { components } from "@/shared/api/schema.gen";
import { effectiveOperations, effectiveFieldRoots, sourceFieldRoot, type SourceCatalogue } from "./sync-mapping-api";

type Predicate = components["schemas"]["FieldPredicate"];
type Selection = components["schemas"]["PullSelection"] | null | undefined;
type Scalar = "text" | "boolean" | "integer";
export type PredicateField = { name: string; scalar: Scalar; operator: "equals" | "contains" };

export function predicateFields(catalogue: SourceCatalogue | null, entity: string): PredicateField[] {
  const resource = catalogue?.resources.find(item => item.entity === entity);
  if (!catalogue || !resource) return [];
  const granted = effectiveOperations(catalogue, entity);
  if (!resource.operations.some(op => (op === "read_one" || op === "read_page") && granted.includes(op))) return [];
  const roots = effectiveFieldRoots(catalogue, entity);
  return resource.fields.flatMap(({ name, value }) => {
    if (!roots.includes(sourceFieldRoot(name))) return [];
    const item = value.kind === "array" ? value.items : value;
    if (item?.kind !== "scalar" || (item.scalar !== "text" && item.scalar !== "boolean" && item.scalar !== "integer")) return [];
    return [{ name, scalar: item.scalar, operator: value.kind === "array" ? "contains" : "equals" }];
  });
}

export function validOperand(field: PredicateField, operand: unknown): boolean {
  if (field.scalar === "text") return typeof operand === "string";
  if (field.scalar === "boolean") return typeof operand === "boolean";
  if (typeof operand === "number") return Number.isSafeInteger(operand);
  const nativeJSON = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };
  if (!nativeJSON.isRawJSON?.(operand)) return false;
  const raw = JSON.stringify(operand);
  return /^-?(0|[1-9]\d*)$/.test(raw) && Number.isSafeInteger(Number(raw));
}

export function canEditPredicate(fields: PredicateField[], predicate: Predicate): boolean {
  const field = fields.find(f => f.name === predicate.field);
  return !!field && field.operator in predicate &&
    Object.keys(predicate).every(key => key === "field" || key === field.operator) &&
    validOperand(field, predicate[field.operator]);
}

export function predicateEditsAllowed(original: Selection, draft: Selection, catalogue: SourceCatalogue | null): boolean {
  if (draft === original) return true;
  const entities = new Set([...Object.keys(original?.filters ?? {}), ...Object.keys(draft?.filters ?? {})]);
  return [...entities].every(entity => {
    const filter = draft?.filters?.[entity];
    const before = original?.filters?.[entity];
    if (filter === before) return true;
    const fields = predicateFields(catalogue, entity);
    return (["include", "exclude"] as const).every(kind => {
      if (before?.[kind] === filter?.[kind]) return true;
      const saved = new Set(before?.[kind]);
      const edited = new Set(filter?.[kind]);
      // Draft edits keep the original predicate objects. Opaque saved predicates
      // can pass through unchanged without becoming authorable on this client.
      for (const p of edited) if (!saved.has(p) && !canEditPredicate(fields, p)) return false;
      for (const p of saved) if (!edited.has(p) && !canEditPredicate(fields, p)) return false;
      return true;
    });
  });
}
