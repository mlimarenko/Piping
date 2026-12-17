import { useId } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { Input } from "@/shared/ui-primitives/input";
import FormField from "@/shared/ui-shared/FormField";
import type { ArgsFormProps } from "../OperatorArgsForm";

const hasFieldSegment = (path: string) =>
  path.split(".").some((segment) => segment.trim().length > 0);

const isNotBlank = (value: string) => value.trim().length > 0;

const schema = z.object({
  field: z.string().refine(hasFieldSegment),
  fmt_in: z.string().refine(isNotBlank),
  fmt_out: z.string().refine(isNotBlank),
});

const DateFormatArgs = ({ args, onChange, disabled }: ArgsFormProps) => {
  const { t } = useTranslation();
  const id = useId();
  const fieldId = `${id}-field`;
  const fmtInId = `${id}-fmt-in`;
  const fmtOutId = `${id}-fmt-out`;
  const field = (args.field as string | undefined) ?? "";
  const fmtIn = typeof args.fmt_in === "string" ? args.fmt_in : "";
  const fmtOut = typeof args.fmt_out === "string" ? args.fmt_out : "";

  const result = schema.safeParse({ field, fmt_in: fmtIn, fmt_out: fmtOut });
  const err = (path: string) =>
    !result.success && result.error.issues.some((i) => i.path[0] === path)
      ? t("required")
      : undefined;

  return (
    <div className="space-y-2">
      <FormField
        htmlFor={fieldId}
        label={t("sync.mapping.args.fieldPath", "Field path")}
        required
        error={err("field")}
      >
        <Input
          id={fieldId}
          className="h-9 text-sm font-mono border-input/30 mt-1"
          placeholder="created_at"
          value={field}
          disabled={disabled}
          onChange={(e) => onChange({ ...args, field: e.target.value })}
        />
      </FormField>
      <FormField
        htmlFor={fmtInId}
        label={t("sync.mapping.args.inputFormat", "Input format")}
        required
        error={err("fmt_in")}
      >
        <Input
          id={fmtInId}
          className="h-9 text-sm font-mono border-input/30 mt-1"
          placeholder="%Y-%m-%d"
          value={fmtIn}
          disabled={disabled}
          onChange={(e) => onChange({ ...args, fmt_in: e.target.value })}
        />
      </FormField>
      <FormField
        htmlFor={fmtOutId}
        label={t("sync.mapping.args.outputFormat", "Output format")}
        required
        error={err("fmt_out")}
      >
        <Input
          id={fmtOutId}
          className="h-9 text-sm font-mono border-input/30 mt-1"
          placeholder="%d.%m.%Y"
          value={fmtOut}
          disabled={disabled}
          onChange={(e) => onChange({ ...args, fmt_out: e.target.value })}
        />
      </FormField>
    </div>
  );
};

export default DateFormatArgs;
