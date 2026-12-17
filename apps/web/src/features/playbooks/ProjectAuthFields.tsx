import { useId } from "react";
import { useTranslation } from "react-i18next";

import FormSelect from "@/shared/ui-shared/FormSelect";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import { Input } from "@/shared/ui-primitives/input";

import FormField from "@/shared/ui-shared/FormField";
import type { ProjectForm } from "./projectFormModel";
import type { ProjectAuthOptions } from "./useProjectAuthOptions";

function SshPickerGap({ gap }: Readonly<{ gap: "forbidden" | "error" }>) {
  const { t } = useTranslation();
  return (
    <p className="text-xs text-status-warning">
      {t(gap === "forbidden" ? "playbooks.page.projects.workspace.sshRecordsForbidden" : "playbooks.page.projects.workspace.sshRecordsUnavailable", {
        defaultValue: gap === "forbidden"
          ? "You do not have permission to read SSH records."
          : "SSH records could not be loaded.",
      })}
    </p>
  );
}

/** Named, permission-scoped SSH record picker shared by project Git auth and native job inventory. */
export function SshRecordField({ id, value, onChange, options, disabled = false, error }: Readonly<{
  id: string;
  value: string;
  onChange: (id: string) => void;
  options: ProjectAuthOptions;
  disabled?: boolean;
  error?: string;
}>) {
  const { t } = useTranslation();
  const items: Array<{ id: string; label: string; searchText?: string; disabled?: boolean }> = options.sshRecords.map((record) => ({ id: record.id, label: record.name, searchText: [record.name, record.protocol].filter(Boolean).join(" ") }));
  if (value && !items.some((item) => item.id === value)) {
    items.push({ id: value, label: t("playbooks.page.projects.workspace.sshRecordUnavailable", { defaultValue: "SSH record unavailable" }), disabled: true });
  }
  return (
    <FormField label={t("playbooks.page.projects.workspace.sshRecord", { defaultValue: "SSH record" })} htmlFor={id}>
      <SearchableSelect
        id={id}
        value={value}
        onValueChange={onChange}
        disabled={disabled || options.sshRecordsLoading || options.sshRecordsGap !== null}
        isLoading={options.sshRecordsLoading}
        items={items}
        placeholder={t("playbooks.page.projects.workspace.selectSshRecord", { defaultValue: "Select an SSH record" })}
        searchPlaceholder={t("search")}
        emptyText={t("playbooks.page.projects.workspace.noSshRecords", { defaultValue: "No SSH records available" })}
      />
      {options.sshRecordsGap && <SshPickerGap gap={options.sshRecordsGap} />}
      {error && <p role="alert" className="text-xs text-status-warning">{error}</p>}
    </FormField>
  );
}

/** Git credentials for a project: create-time token or edit-time named pickers. */
export function ProjectAuthFields({ form, onChange, options, disabled = false, credentialMode = "create" }: Readonly<{
  form: ProjectForm;
  onChange: React.Dispatch<React.SetStateAction<ProjectForm>>;
  options: ProjectAuthOptions;
  disabled?: boolean;
  /** Create requires a token; edit keeps the stored token when the field is blank. */
  credentialMode?: "create" | "edit";
}>) {
  const { t } = useTranslation();
  const fieldId = useId();
  const patch = (value: Partial<ProjectForm>) => onChange((prev) => ({ ...prev, ...value }));
  return (
    <>
      <FormSelect label={t("playbooks.page.projects.workspace.authentication", { defaultValue: "Authentication" })} value={form.authKind} onValueChange={(value) => patch({ authKind: value })} options={[
        { value: "anonymous", label: t("playbooks.page.projects.workspace.authAnonymous", { defaultValue: "No credentials" }) },
        { value: "https_basic", label: t("playbooks.page.projects.workspace.authUsernameToken", { defaultValue: "Username and token" }) },
        { value: "https_bearer", label: t("playbooks.page.projects.workspace.authToken", { defaultValue: "Token" }) },
        { value: "ssh_record", label: t("playbooks.page.projects.workspace.authSshKey", { defaultValue: "SSH key" }) },
      ]} />
      {form.authKind === "https_basic" && <FormField label={t("playbooks.page.projects.workspace.username", { defaultValue: "Username" })} htmlFor={`${fieldId}-username`}><Input id={`${fieldId}-username`} value={form.username} disabled={disabled} onChange={(event) => patch({ username: event.target.value })} /></FormField>}
      {(form.authKind === "https_basic" || form.authKind === "https_bearer") && (
        <FormField
          label={t("playbooks.page.projects.workspace.accessToken", { defaultValue: "Access token" })}
          htmlFor={`${fieldId}-access-token`}
          help={t(credentialMode === "create"
            ? "playbooks.page.projects.workspace.accessTokenHint"
            : "playbooks.page.projects.workspace.accessTokenEditHint", {
            defaultValue: credentialMode === "create"
              ? "The token is only used for this project and cannot be viewed after saving."
              : "Leave blank to keep the stored token. Enter a new token to replace it; the value is never returned.",
          })}
        >
          <Input id={`${fieldId}-access-token`} type="password" autoComplete="new-password" value={form.newCredentialValue} disabled={disabled} onChange={(event) => patch({ newCredentialValue: event.target.value })} />
        </FormField>
      )}
      {form.authKind === "ssh_record" && (
        <SshRecordField
          id={`${fieldId}-ssh-record`}
          value={form.sshRecordId}
          onChange={(sshRecordId) => patch({ sshRecordId })}
          options={options}
          disabled={disabled}
        />
      )}
    </>
  );
}
