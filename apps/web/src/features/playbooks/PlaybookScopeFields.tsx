import { useId } from "react";
import { useTranslation } from "react-i18next";
import EntitySelect from "@/shared/ui-shared/EntitySelect";
import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import FormSelect from "@/shared/ui-shared/FormSelect";
import type { PlaybookAssignmentScopeKind } from "@/features/playbooks/api";
import { FieldHelp } from "@/shared/ui-shared/FieldHelp";
import { automationDocUrl } from "@/shared/lib/automationDocs";
import type { PlaybookScopeEntities } from "./usePlaybookScopeEntities";
import { ASSIGNMENT_SCOPES } from "./assignmentFormModel";

interface PlaybookScopeFieldsProps {
  scopeKind: PlaybookAssignmentScopeKind;
  scopeId: string;
  onScopeKindChange: (next: PlaybookAssignmentScopeKind) => void;
  onScopeIdChange: (next: string) => void;
  entities: PlaybookScopeEntities;
}

const PlaybookScopeFields = ({
  scopeKind,
  scopeId,
  onScopeKindChange,
  onScopeIdChange,
  entities,
}: PlaybookScopeFieldsProps) => {
  const { t, i18n } = useTranslation();
  const targetId = useId();
  const options =
    scopeKind === "global" ? [] : entities.optionsByScope[scopeKind] ?? [];

  return (
    <FormGrid className="gap-3 md:grid-cols-2">
      <FormSelect
        value={scopeKind}
        onValueChange={(value) => {
          onScopeKindChange(value);
          onScopeIdChange("");
        }}
        label={t("playbooks.page.fields.scopeKind")}
        labelAccessory={<FieldHelp text={t("playbooks.page.help.scopeKind")} href={automationDocUrl(i18n.resolvedLanguage, "targets", "assignments")} />}
        options={ASSIGNMENT_SCOPES.map((kind) => ({
          value: kind,
          label: t(`playbooks.page.scope.${kind}`),
        }))}
      />
      {scopeKind !== "global" && (
        <FormField
          htmlFor={targetId}
          label={t(`playbooks.page.scope.${scopeKind}`)}
          labelAccessory={<FieldHelp text={t("playbooks.page.help.scopeTarget")} href={automationDocUrl(i18n.resolvedLanguage, "targets", "assignments")} />}
          required
        >
          <EntitySelect
            id={targetId}
            items={options.map((option) => ({ id: option.id, label: option.name }))}
            value={scopeId}
            onValueChange={onScopeIdChange}
            placeholder={
              entities.isPending
                ? t("loading")
                : options.length === 0
                  ? t("playbooks.page.placeholders.noScopeTargets")
                  : t("playbooks.page.placeholders.scopeTarget")
            }
            searchPlaceholder={t("search")}
          />
        </FormField>
      )}
    </FormGrid>
  );
};

export default PlaybookScopeFields;
