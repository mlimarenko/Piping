import { useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { Input } from "@/shared/ui-primitives/input";
import FormSelect from "@/shared/ui-shared/FormSelect";
import FormField from "@/shared/ui-shared/FormField";
import type { ArgsFormProps } from "../OperatorArgsForm";
import { literalValueMatchesType } from "@/features/inventory/sync-mapping-api";

/**
 * literal(value) — constant value with a real JSON type.
 *
 * Args: { value: string | number | boolean | null,
 *         value_type: "string" | "number" | "boolean" | "null" }.
 * The committed value always matches `value_type`; a number the form cannot
 * represent exactly is refused with an explicit state instead of being rounded,
 * stored as a string or replaced by a default.
 */

const schema = z.object({
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  value_type: z.enum(["string", "number", "boolean", "null"]),
});

const VALUE_TYPES = ["string", "number", "boolean", "null"] as const;
type ValueType = (typeof VALUE_TYPES)[number];

const valueMatchesType = literalValueMatchesType;

/** Accept only a token whose JS value serializes back to the same text. */
const parseExactNumber = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return String(parsed) === trimmed ? parsed : undefined;
};

const LiteralArgs = ({ args, onChange, disabled }: ArgsFormProps) => {
  const { t } = useTranslation();
  const valueType = (args.value_type as ValueType | undefined) ?? "string";
  const rawValue = args.value;
  const currentText = typeof rawValue === "string"
    ? rawValue
    : typeof rawValue === "number" || typeof rawValue === "boolean"
      ? String(rawValue)
      : "";
  // Only a rejected type switch needs local state; an invalid literal value
  // itself lives in the draft so Save can be blocked and the text is not stale.
  const [switchError, setSwitchError] = useState<string | null>(null);

  const result = schema.safeParse(args);
  const shapeError = !result.success
    ? result.error.issues.find((issue) => issue.path[0] === "value")?.message
    : undefined;
  const mismatchError = !shapeError && !valueMatchesType(rawValue, valueType)
    ? valueType === "number"
      ? t("sync.mapping.args.numberExactRequired")
      : t("sync.mapping.args.valueTypeMismatch")
    : undefined;

  const commit = (value: unknown, type: ValueType) => {
    setSwitchError(null);
    onChange({ ...args, value, value_type: type });
  };

  const changeType = (next: ValueType) => {
    if (next === valueType) return;
    setSwitchError(null);
    if (next === "null") {
      commit(null, "null");
      return;
    }
    if (next === "string") {
      commit(currentText, "string");
      return;
    }
    if (next === "boolean") {
      if (typeof rawValue === "boolean") {
        commit(rawValue, "boolean");
      } else if (rawValue === "true" || rawValue === "false") {
        commit(rawValue === "true", "boolean");
      } else {
        setSwitchError(t("sync.mapping.args.booleanValueRequired"));
      }
      return;
    }
    const parsed = parseExactNumber(currentText);
    // Invalid numeric text stays in the draft as text so the editor can block
    // saving it; it is never rounded or stored as a JSON number.
    commit(parsed === undefined ? currentText : parsed, "number");
  };

  const valueError = shapeError ?? switchError ?? mismatchError;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <FormField
          htmlFor="literal-value"
          label={t("sync.mapping.args.value", "Value")}
          error={valueError}
          className="flex-1 basis-36"
        >
          {valueType === "boolean" ? (
            <FormSelect
              id="literal-value"
              value={rawValue === true ? "true" : "false"}
              disabled={disabled}
              onValueChange={(next) => commit(next === "true", "boolean")}
              className="mt-1"
              options={[{ value: "true", label: "true" }, { value: "false", label: "false" }]}
            />
          ) : (
            <Input
              id="literal-value"
              className="h-9 text-sm font-mono border-input/30 mt-1"
              placeholder={valueType === "string" ? '"constant"' : valueType === "null" ? "null" : "0"}
              value={valueType === "null" ? "null" : currentText}
              disabled={disabled || valueType === "null"}
              aria-invalid={valueError ? true : undefined}
              onChange={(event) => {
                const text = event.target.value;
                if (valueType === "string") {
                  commit(text, "string");
                  return;
                }
                if (valueType !== "number") return;
                const parsed = parseExactNumber(text);
                commit(parsed === undefined ? text : parsed, "number");
              }}
            />
          )}
        </FormField>
        <FormSelect
          id="literal-type"
          label={t("sync.mapping.args.type", "Type")}
          value={valueType}
          disabled={disabled}
          onValueChange={(next) => changeType(next)}
          className="w-28 max-w-full"
          options={VALUE_TYPES.map((type) => ({ value: type, label: type }))}
        />
      </div>
    </div>
  );
};

export default LiteralArgs;
