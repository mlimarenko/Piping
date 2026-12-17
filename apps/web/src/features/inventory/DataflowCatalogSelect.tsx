import { useId } from "react";
import { useTranslation } from "react-i18next";
import FormSelect, { type FormSelectOption, type FormSelectProps } from "@/shared/ui-shared/FormSelect";
import CatalogRetry, { type Catalogue } from "./CatalogRetry";

type Props = FormSelectProps & {
  catalogue: Catalogue;
  emptyLabel: string;
  clearOption?: FormSelectOption;
};

/** Unavailable references stay distinct from an explicit clear, even after a failed refresh. */
export default function DataflowCatalogSelect({ catalogue, emptyLabel, clearOption, options, ...field }: Readonly<Props>) {
  const { t } = useTranslation();
  const generatedId = useId();
  const id = field.id ?? generatedId;
  const choices: FormSelectOption[] = [{ value: "", label: emptyLabel }];
  if (clearOption) choices.push(clearOption);
  if (catalogue.isSuccess) choices.push(...options);
  if (!choices.some(choice => choice.value === field.value)) {
    choices.push({ value: field.value, label: t(catalogue.isPending ? "loading" : "dataflows.nameUnavailable"), disabled: true });
  }
  return <FormSelect {...field} id={id} options={choices}
    disabled={field.disabled || catalogue.isPending}
    error={catalogue.isError ? t("dataflows.optionsUnavailable") : field.error}
    labelAccessory={<CatalogRetry catalogue={catalogue} controlId={id} />} />;
}
