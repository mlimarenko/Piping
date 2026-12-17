import { useId, useLayoutEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import EntitySelect from "@/shared/ui-shared/EntitySelect";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import FormSelect from "@/shared/ui-shared/FormSelect";
import { CONNCONF_SCOPE_TYPES, type ConnConfScopeType } from "./api";
import { SCOPE_I18N_KEY, scopeTargetsQuery } from "./scopeCatalog";

interface AssignmentFieldsProps {
  scopeType: ConnConfScopeType;
  scopeId: string;
  weight: string | number;
  onScopeChange: (scope: ConnConfScopeType) => void;
  onTargetChange: (id: string) => void;
  onWeightChange: (weight: string) => void;
  status?: { enabled: boolean; onChange: (enabled: boolean) => void };
  errors?: { scopeId?: string; weight?: string };
}

function AssignmentTarget({ scope, value, onChange, error }: {
  scope: Exclude<ConnConfScopeType, "global">;
  value: string;
  onChange: (id: string) => void;
  error?: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const targets = useQuery(scopeTargetsQuery(scope));
  const label = t("connectionConfig.assignments.target");
  const retrying = useRef(false);
  const picker = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!retrying.current || targets.isFetching) return;
    retrying.current = false;
    if (targets.isSuccess && document.activeElement === document.body) picker.current?.focus();
  }, [targets.isFetching, targets.isSuccess]);
  return (
    <FormField htmlFor={id} label={label} required error={targets.isError ? t("connectionConfig.assignments.targetsFailed") : error}>
      <FormFieldControl>
        <EntitySelect
          id={id}
          ref={picker}
          aria-label={label}
          value={value}
          selectedLabel={value ? t(targets.isPending ? "loading" : "connectionConfig.assignments.scopeUnavailable") : null}
          onValueChange={onChange}
          disabled={targets.isPending || targets.isError}
          placeholder={targets.isPending ? t("loading") : t("connectionConfig.assignments.pickTarget")}
          searchPlaceholder={t("search")}
          items={(targets.data?.items ?? []).map(({ id, name }) => ({ id, label: name }))}
        />
      </FormFieldControl>
      {targets.isError && (
        <Button type="button" variant="outline" aria-disabled={targets.isFetching} onClick={() => {
          if (targets.isFetching) return;
          retrying.current = true;
          void targets.refetch();
        }}>{targets.isFetching ? t("loading") : t("retry")}</Button>
      )}
    </FormField>
  );
}

export default function AssignmentFields({
  scopeType, scopeId, weight, onScopeChange, onTargetChange, onWeightChange, status, errors,
}: AssignmentFieldsProps) {
  const { t } = useTranslation();
  const weightId = useId();
  return (
    <>
      <FormGrid className="grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-4">
        <FormSelect
          value={scopeType}
          onValueChange={onScopeChange}
          label={t("connectionConfig.assignments.scopeType")}
          options={CONNCONF_SCOPE_TYPES.map(scope => ({
            value: scope, label: t(`connectionConfig.scope.${SCOPE_I18N_KEY[scope]}`),
          }))}
        />
        {scopeType !== "global" && (
          <AssignmentTarget key={scopeType} scope={scopeType} value={scopeId} onChange={onTargetChange} error={errors?.scopeId} />
        )}
      </FormGrid>
      <FormGrid className="max-w-[21rem] gap-4 sm:grid-cols-2">
        <FormField htmlFor={weightId} label={t("connectionConfig.assignments.weight")} error={errors?.weight}>
          <FormFieldControl>
            <Input id={weightId} type="number" value={weight} onChange={e => onWeightChange(e.target.value)} />
          </FormFieldControl>
        </FormField>
        {status && (
          <FormField>
            <SwitchRow label={t("enabled")} checked={status.enabled} onCheckedChange={status.onChange} />
          </FormField>
        )}
      </FormGrid>
    </>
  );
}
