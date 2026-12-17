import { useId, useLayoutEffect, useReducer, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { notify } from "@/shared/lib/notifications";
import type { EntityCustomFieldsHandle } from "./components/custom-fields/EntityCustomFieldsSection";
import { CustomFieldValidationError } from "./components/custom-fields/customFieldErrors";
import { customFieldDataRecord, emptyCustomFieldDraft } from "./components/custom-fields/entityCustomFieldDraft";
import { DATAFLOW_CATALOG_ROUTES, dataflowCatalogLabelKey, type DataflowCatalogSection } from "./dataflowCatalogRoutes";

const reveal = { block: "nearest", inline: "nearest", container: "nearest" } as const;
type CustomFields = (stored: unknown) => { custom_field_data?: Record<string, unknown> };

export function useDataflowEditorAccess(section: DataflowCatalogSection) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const readable = usePermissions().can("READ", "INVENTORY");
  // A draft that used catalogue data must not become a create-only submission on revocation.
  const [hadRead, setHadRead] = useState(readable);
  if (readable && !hadRead) setHadRead(true);
  const accessError = hadRead && !readable ? t("dataflows.readRevoked") : null;
  const destination = readable ? DATAFLOW_CATALOG_ROUTES[section] : "/";
  const onSaved = () => {
    if (!readable) notify("success", t("dataflows.createdWithoutRead"));
    return navigate(destination, { replace: !readable });
  };
  return {
    readable, accessError, onSaved,
    navigation: {
      onBack: () => void navigate(destination),
      backLabel: readable ? t(section === "flows" ? "dataflows.back" : dataflowCatalogLabelKey(section)) : t("dataflows.home"),
    },
  };
}

/** Return false for a validation failure. Editing one error must not jump to the next. */
export function useDataflowEditorForm({ readable, accessError }: ReturnType<typeof useDataflowEditorAccess>, save: (buildFields: CustomFields) => false | void) {
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const fields = useRef<EntityCustomFieldsHandle | null>(null);
  const [customDraft, setCustomDraft] = useState(emptyCustomFieldDraft);
  const [attempt, focusInvalid] = useReducer((count: number) => count + 1, 0);
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (accessError) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      const handle = fields.current;
      if ((!readable || handle) && save(stored => handle && readable
        ? { custom_field_data: handle.buildPayload() ?? customFieldDataRecord(stored) }
        : {}) !== false) return;
    } catch (error) {
      if (!(error instanceof CustomFieldValidationError)) throw error;
    }
    focusInvalid();
  };
  useLayoutEffect(() => {
    if (!attempt) return;
    const form = ref.current;
    const invalid = form?.querySelector<HTMLElement>('[aria-invalid="true"]')
      ?? form?.querySelector<HTMLElement>(':is([role="alert"],[role="status"])[tabindex="-1"]');
    if (!form || !invalid) return;
    const details = invalid.closest("details");
    if (details) details.open = true;
    let target = invalid;
    if (invalid instanceof HTMLFieldSetElement) {
      target = invalid.querySelector<HTMLElement>('input:enabled:not([type="hidden"]),textarea:enabled,select:enabled,button:enabled,[contenteditable="true"]')
        ?? invalid.querySelector<HTMLElement>('[role="alert"]') ?? invalid;
    } else if (invalid.matches(":disabled")) {
      const retry = Array.from(form.querySelectorAll<HTMLButtonElement>("button[aria-controls]:enabled"))
        .find(button => button.getAttribute("aria-controls") === invalid.id);
      target = retry ?? document.getElementById(invalid.getAttribute("aria-describedby") ?? "") ?? invalid;
    }
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ ...reveal, block: "center" });
    const description = invalid.getAttribute("aria-describedby")?.split(" ").at(-1);
    if (description) document.getElementById(description)?.scrollIntoView?.(reveal);
  }, [attempt]);
  return {
    form: { id, ref, noValidate: true, onSubmit }, trigger, showErrors: attempt > 0, customDirty: customDraft.dirty.length > 0,
    customFieldProps: {
      onRegister: (handle: EntityCustomFieldsHandle | null) => { fields.current = handle; },
      draftState: customDraft,
      onDraftChange: setCustomDraft,
    },
  };
}
