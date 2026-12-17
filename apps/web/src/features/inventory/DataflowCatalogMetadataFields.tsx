import { useId, useRef, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import EntityPicker from "@/shared/forms/EntityPicker";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import MultiSelect from "@/shared/ui-shared/MultiSelect";
import CatalogRetry from "./CatalogRetry";
import EntityCustomFieldsSection from "./components/custom-fields/EntityCustomFieldsSection";
import { inventoryResourceOptions, inventoryResourceOptionsQuery } from "./resourceOptions";

/** Form state shared by catalog editors. The wire payload remains schema-derived. */
export type CatalogMetadataDraft = {
  owner_id?: string | null;
  tenant_id?: string | null;
  tags?: string[];
};

export function ResourceRelation({ entity, label, value, onChange, disabled }: Readonly<{
  entity: "Owners" | "Tenants";
  label: string;
  value: string | null | undefined;
  onChange: (value: string | null) => void;
  disabled: boolean;
}>) {
  const { t } = useTranslation();
  const options = useQuery({ ...inventoryResourceOptionsQuery(entity), enabled: !disabled });
  const id = useId();
  const retry = useRef<HTMLButtonElement>(null);
  const items = options.isSuccess ? options.data.items : [];
  return <FormField label={label} htmlFor={id} error={options.isError && t("dataTable.errorDescription")}
    labelAccessory={<CatalogRetry ref={retry} catalogue={options} controlId={id} label={label} />}>
    <FormFieldControl>
      <EntityPicker id={id} entity={entity} label={label} value={value ?? ""} onChange={next => onChange(next || null)}
        options={inventoryResourceOptions(entity, items)}
        placeholder={value ? t(options.isPending ? "loading" : "dataflows.nameUnavailable") : t("select")}
        loading={options.isPending} disabled={disabled || options.isError} />
    </FormFieldControl>
    {value && !disabled && <Button type="button" variant="ghost" size="sm" className="self-start text-xs"
      disabled={options.isPending} aria-label={`${t("clear")}: ${label}`} onClick={() => {
        onChange(null);
        (retry.current ?? document.getElementById(id))?.focus();
      }}>{t("clear")}</Button>}
  </FormField>;
}

/** Native owner, tenant, tag and custom-field metadata; no parallel metadata subsystem. */
export default function DataflowCatalogMetadataFields({ draft, onChange, disabled = false, tagsDisabled = false, ...fields }: Readonly<{
  draft: CatalogMetadataDraft;
  onChange: (change: CatalogMetadataDraft) => void;
  tagsDisabled?: boolean;
} & ComponentProps<typeof EntityCustomFieldsSection>>) {
  const { t } = useTranslation();
  const tags = useQuery({ ...inventoryResourceOptionsQuery("Tags"), enabled: !tagsDisabled && !disabled });
  const tagsId = useId();
  const tagLabel = t("inventory.resources.fields.tags");
  return <>
    <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
      <ResourceRelation entity="Owners" label={t("inventory.resources.fields.owner")} value={draft.owner_id} onChange={owner_id => onChange({ ...draft, owner_id })} disabled={disabled} />
      <ResourceRelation entity="Tenants" label={t("inventory.resources.fields.tenant")} value={draft.tenant_id} onChange={tenant_id => onChange({ ...draft, tenant_id })} disabled={disabled} />
      {!tagsDisabled && <FormField label={tagLabel} htmlFor={tagsId} className="@lg:col-span-2"
        error={tags.isError && t("dataTable.errorDescription")} labelAccessory={<CatalogRetry catalogue={tags} controlId={tagsId} />}>
        <MultiSelect id={tagsId} aria-label={tagLabel} items={(tags.isSuccess ? tags.data.items : []).map(row => ({ id: row.id, label: row.name, searchText: row.slug }))}
          value={draft.tags ?? []} onValueChange={tags => onChange({ ...draft, tags })} disabled={disabled || tags.isPending || tags.isError} />
      </FormField>}
    </div>
    <EntityCustomFieldsSection {...fields} hideUnsupported disabled={disabled} />
  </>;
}
