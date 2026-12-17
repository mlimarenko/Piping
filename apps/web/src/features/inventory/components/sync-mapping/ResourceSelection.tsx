import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import type { components } from "@/shared/api/schema.gen";
import FormSelect from "@/shared/ui-shared/FormSelect";
import { selectionScalarText } from "../../sync-mapping-api";
import { canEditPredicate, validOperand, type PredicateField } from "../../selectionPredicates";

type ObjectSelection = components["schemas"]["ObjectSelection"];
type Predicate = components["schemas"]["FieldPredicate"];
export default function ResourceSelection({ resource, value, readonly, numericValuesExact = true, fields, catalogueFetching, onRefreshCatalogue, onChange, onPendingChange }: {
  resource: string;
  value: ObjectSelection | undefined;
  readonly: boolean;
  numericValuesExact?: boolean;
  fields: PredicateField[];
  catalogueFetching: boolean;
  onRefreshCatalogue?: () => void;
  onChange: (value: ObjectSelection) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const [confirmAll, setConfirmAll] = useState(false);
  const [addingPredicate, setAddingPredicate] = useState(false);
  const [predicateKind, setPredicateKind] = useState<"include" | "exclude">("include");
  const [fieldName, setFieldName] = useState("");
  const [operand, setOperand] = useState("");
  const [removePredicate, setRemovePredicate] = useState<{ kind: "include" | "exclude"; index: number } | null>(null);
  useEffect(() => {
    onPendingChange(Boolean(include.trim() || exclude.trim() || confirmAll || addingPredicate || removePredicate));
    return () => onPendingChange(false);
  }, [include, exclude, confirmAll, addingPredicate, removePredicate, onPendingChange]);
  const field = fields.find((option) => option.name === fieldName);
  const parsed = field?.scalar === "boolean" ? (operand === "true" ? true : operand === "false" ? false : undefined)
    : field?.scalar === "integer" ? (/^-?(0|[1-9]\d*)$/.test(operand) && Number.isSafeInteger(Number(operand)) ? Number(operand) : undefined)
      : operand;
  const canAdd = field && parsed !== undefined && (field.scalar !== "text" || operand.length > 0) && validOperand(field, parsed);
  const cancelPredicate = () => { setAddingPredicate(false); setFieldName(""); setOperand(""); };
  const addPredicate = () => {
    if (!field || !canAdd || readonly) return;
    const predicate: Predicate = { field: field.name, [field.operator]: parsed };
    onChange({ ...value, [predicateKind]: [...(value?.[predicateKind] ?? []), predicate] });
    cancelPredicate();
  };
  const includeIds = value?.include_ids ?? [];
  const excludeIds = value?.exclude_ids ?? [];
  const add = (kind: "include_ids" | "exclude_ids", input: string, reset: (s: string) => void) => {
    const entry = input.trim();
    if (!entry || (value?.[kind] ?? []).includes(entry)) return;
    onChange({ ...value, [kind]: [...(value?.[kind] ?? []), entry] });
    reset("");
    setConfirmAll(false);
  };
  return <section className="space-y-3 border-b border-border p-4" aria-label={t("sync.mapping.selection.title")}>
    <div>
      <h3 className="text-sm font-semibold">{t("sync.mapping.selection.title")}: {resource}</h3>
      <p className="text-xs text-muted-foreground">{t("sync.mapping.selection.description")}</p>
    </div>
    {(["include_ids", "exclude_ids"] as const).map((kind) => {
      const isInclude = kind === "include_ids";
      const ids = isInclude ? includeIds : excludeIds;
      const input = isInclude ? include : exclude;
      const setInput = isInclude ? setInclude : setExclude;
      return <div key={kind} className="space-y-2">
        <p className="text-sm font-medium">{t(isInclude ? "sync.mapping.selection.include" : "sync.mapping.selection.exclude")}</p>
        {ids.length === 0 && <p className="text-xs text-muted-foreground">{t(isInclude ? "sync.mapping.selection.all" : "sync.mapping.selection.none")}</p>}
        <ul className="space-y-1">
          {ids.map((entry, index) => <li key={`${entry}-${index}`} className="flex items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-all">{entry}</span>
            {!readonly && !(isInclude && ids.length === 1) && <Button type="button" variant="outline" size="sm"
              onClick={() => onChange({ ...value, [kind]: ids.filter((_, i) => i !== index) })}>
              {t("sync.mapping.selection.remove", { id: entry })}
            </Button>}
          </li>)}
        </ul>
        {!readonly && <div className="flex flex-wrap gap-2">
          <label className="sr-only" htmlFor={`${id}-${kind}`}>{t(isInclude ? "sync.mapping.selection.addInclude" : "sync.mapping.selection.addExclude")}</label>
          <Input id={`${id}-${kind}`} className="min-w-0 flex-1" value={input} onChange={(event) => setInput(event.target.value)} />
          <Button type="button" variant="outline" size="sm" disabled={!input.trim()} onClick={() => add(kind, input, setInput)}>
            {t(isInclude ? "sync.mapping.selection.addInclude" : "sync.mapping.selection.addExclude")}
          </Button>
        </div>}
        {isInclude && ids.length > 0 && !readonly && (confirmAll
          ? <div className="space-y-2">
              <p role="alert" className="text-sm">{t("sync.mapping.selection.confirmAll")}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => { onChange({ ...value, include_ids: [] }); setConfirmAll(false); }}>{t("sync.mapping.selection.confirmRemove")}</Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirmAll(false)}>{t("cancel")}</Button>
              </div>
            </div>
          : <Button type="button" variant="outline" size="sm" onClick={() => setConfirmAll(true)}>{t("sync.mapping.selection.removeRestriction")}</Button>)}
      </div>;
    })}
    <div className="space-y-2 text-sm">
      <p className="font-medium">{t("sync.mapping.selection.conditions")}</p>
      <p className="text-xs text-muted-foreground">{t("sync.mapping.selection.conditionLogic")}</p>
      {(["include", "exclude"] as const).map((kind) => <ul key={kind} className="space-y-2">
        {(value?.[kind] ?? []).map((p, index) => {
          const operator = "equals" in p ? "equals" : "contains";
          const actual = p[operator];
          const editable = canEditPredicate(fields, p);
          const display = typeof actual === "number" && !numericValuesExact
            ? t("sync.mapping.selection.numberUnavailable")
            : selectionScalarText(actual) ?? t("sync.mapping.selection.complex");
          const removing = removePredicate?.kind === kind && removePredicate.index === index;
          return <li key={`${kind}-${index}`} className="space-y-1">
            <span>{t(kind === "include" ? "sync.mapping.selection.includePredicate" : "sync.mapping.selection.excludePredicate")}: {p.field} {t(`sync.mapping.selection.${operator}`)} {display}</span>
            {!editable && <> — {t("sync.mapping.selection.preserved")}</>}
            {!readonly && editable && !removing && <Button type="button" variant="outline" size="sm" onClick={() => setRemovePredicate({ kind, index })}>{t("sync.mapping.selection.removeCondition")}</Button>}
            {removing && <div role="alert" className="space-y-1">
              <p>{t("sync.mapping.selection.removeConditionWarning")}</p>
              <Button type="button" variant="outline" size="sm" disabled={readonly || !editable} onClick={() => {
                onChange({ ...value, [kind]: (value?.[kind] ?? []).filter((_, i) => i !== index) });
                setRemovePredicate(null);
              }}>{t("sync.mapping.selection.confirmConditionRemoval")}</Button>{" "}
              <Button type="button" variant="outline" size="sm" onClick={() => setRemovePredicate(null)}>{t("cancel")}</Button>
            </div>}
          </li>;
        })}
      </ul>)}
      {!readonly && fields.length === 0 && <p className="text-xs text-muted-foreground">{t("sync.mapping.selection.conditionsUnavailable")}</p>}
      {!readonly && fields.length === 0 && onRefreshCatalogue && <Button type="button" variant="outline" size="sm" disabled={catalogueFetching} onClick={onRefreshCatalogue}>{t("sync.mapping.selection.refreshCatalogue")}</Button>}
      {!readonly && fields.length > 0 && !addingPredicate && <Button type="button" variant="outline" size="sm" onClick={() => setAddingPredicate(true)}>{t("sync.mapping.selection.addCondition")}</Button>}
      {!readonly && addingPredicate && <div className="space-y-2">
        <FormSelect label={t("sync.mapping.selection.conditionKind")} value={predicateKind} onValueChange={setPredicateKind} options={[
          { value: "include", label: t("sync.mapping.selection.includePredicate") },
          { value: "exclude", label: t("sync.mapping.selection.excludePredicate") },
        ]} />
        <FormSelect label={t("sync.mapping.selection.conditionField")} value={fieldName} onValueChange={(next) => { setFieldName(next); setOperand(""); }} placeholder={t("sync.mapping.selection.chooseField")}
          options={fields.map((option) => ({ value: option.name, label: `${option.name} (${option.scalar}, ${option.operator})` }))} />
        {field && <p>{t(`sync.mapping.selection.${field.operator}`)} · {field.scalar}</p>}
        {field?.scalar === "boolean"
          ? <FormSelect label={t("sync.mapping.selection.conditionValue")} value={operand} onValueChange={setOperand} placeholder={t("sync.mapping.selection.chooseValue")} options={[{ value: "true", label: "true" }, { value: "false", label: "false" }]} />
          : field && <label className="block">{t("sync.mapping.selection.conditionValue")}<Input value={operand} onChange={(event) => setOperand(event.target.value)} /></label>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={!canAdd} onClick={addPredicate}>{t("sync.mapping.selection.addCondition")}</Button>
          <Button type="button" size="sm" variant="outline" onClick={cancelPredicate}>{t("cancel")}</Button>
        </div>
      </div>}
    </div>
  </section>;
}
