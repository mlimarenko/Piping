import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Plus, Trash2 } from "lucide-react";

import { useApiMutation } from "@/shared/api/hooks";
import { RequireCapability } from "@/shared/auth/permissions";
import { notify } from "@/shared/lib/notifications";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormSection from "@/shared/ui-shared/FormSection";
import FormSelect from "@/shared/ui-shared/FormSelect";
import PageState from "@/shared/ui-shared/PageState";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import {
  createStaticTargetGroup,
  getStaticTargetGroup,
  listExporters,
  previewStaticTargetGroup,
  updateStaticTargetGroup,
  type ExporterCatalogItem,
  type StaticTargetGroupDetail,
  type StaticTargetGroupPreviewResponse,
  type StaticTargetGroupRequest,
  type StaticTargetRequest,
} from "@/features/observability/api";
import SdTargetGroups from "./SdTargetGroups";
import {
  EXPORTERS_KEY,
  STATIC_TARGET_GROUPS_KEY,
  SERVICE_DISCOVERY_PREVIEW_KEY,
  staticTargetGroupKey,
} from "./keys";
import {
  OBSERVABILITY_ENTITY_ROUTES,
  observabilityListHref,
  observabilityRecordHref,
} from "./observabilityRoutes";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function saveFailureKey(status: number, hasFieldErrors: boolean) {
  if (status === 403) return "observability.externalTargets.saveDenied";
  if (status === 404) return "observability.externalTargets.notFound";
  if (status === 409) return "observability.externalTargets.conflict";
  if (!hasFieldErrors && (status === 400 || status === 422)) return "observability.externalTargets.checkSettings";
  return "observability.workflow.saveFailed";
}

function targetFieldErrors(fields: Record<string, string>, submitted: StaticTargetGroupRequest, t: TFunction) {
  const errors: Record<string, string> = {};
  for (const [field, reason] of Object.entries(fields)) {
    if (field === "targets.labels" || field === "labels") {
      // The API identifies a rejected label by key, not by row number.
      const sets = field === "targets.labels" ? submitted.targets : [submitted];
      const key = typeof reason === "string" && reason.match(/^label `([A-Za-z_][A-Za-z0-9_]*)`/)?.[1];
      const index = key ? sets.findIndex(item => item.labels && Object.hasOwn(item.labels, key)) : -1;
      if (key && index >= 0) {
        errors[field === "labels" ? field : `targets.${index}.labels`] = t("observability.externalTargets.labelRejected", { key });
      } else {
        errors[field === "labels" ? field : "targets"] = t("observability.externalTargets.checkLabels");
      }
    } else if (field === "targets") {
      const index = submitted.targets.findIndex(item =>
        typeof reason === "string" && reason.includes(`\`${item.address}\``));
      errors[index >= 0 ? `targets.${index}.address` : field] = t("observability.externalTargets.checkAddresses");
    } else if (field === "name" || field === "job") {
      errors[field] = t("observability.externalTargets.tooLong", { limit: field === "name" ? 255 : 128 });
    } else if (field === "slug") {
      errors.slug = t("observability.externalTargets.slugRequired");
    } else if (field === "default_port") {
      errors.default_port = t("observability.externalTargets.defaultPortInvalid");
    } else if (field === "exporter_id") {
      errors.exporter_id = t("observability.externalTargets.exporterRequired");
    }
  }
  return errors;
}

interface TargetDraft {
  key: string;
  address: string;
  labels: string;
  enabled: boolean;
}

interface DraftState {
  name: string;
  slug: string;
  slugTouched: boolean;
  exporterId: string;
  owner: string;
  description: string;
  scheme: string;
  defaultPort: string;
  metricsPath: string;
  job: string;
  labels: string;
  enabled: boolean;
  targets: TargetDraft[];
}

function labelsText(labels: unknown): string {
  return labels && typeof labels === "object" && Object.keys(labels).length
    ? JSON.stringify(labels, null, 2)
    : "";
}

function newTarget(): TargetDraft {
  return { key: crypto.randomUUID(), address: "", labels: "", enabled: true };
}

const EMPTY_DRAFT: DraftState = {
  name: "",
  slug: "",
  slugTouched: false,
  exporterId: "",
  owner: "",
  description: "",
  scheme: "http",
  defaultPort: "",
  metricsPath: "/metrics",
  job: "",
  labels: "",
  enabled: true,
  targets: [newTarget()],
};

function draftFromDetail(detail: StaticTargetGroupDetail): DraftState {
  const group = detail.group;
  return {
    name: group.name,
    slug: group.slug,
    slugTouched: true,
    exporterId: group.exporter_id,
    owner: group.owner ?? "",
    description: group.description ?? "",
    scheme: group.scheme,
    defaultPort: group.default_port != null ? String(group.default_port) : "",
    metricsPath: group.metrics_path,
    job: group.job ?? "",
    labels: labelsText(group.labels),
    enabled: group.enabled,
    targets: [...detail.targets]
      .sort((left, right) => left.sort_order - right.sort_order)
      .map((target) => ({
        key: target.id,
        address: target.address,
        labels: labelsText(target.labels),
        enabled: target.enabled,
      })),
  };
}

const { base, view } = OBSERVABILITY_ENTITY_ROUTES.externalTargets;

interface ExternalTargetFormProps {
  detail: StaticTargetGroupDetail | null;
  exporters: ExporterCatalogItem[];
}

const ExternalTargetForm = ({ detail, exporters }: ExternalTargetFormProps) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [baseline] = useState<DraftState>(() =>
    detail ? draftFromDetail(detail) : EMPTY_DRAFT,
  );
  const [draft, setDraft] = useState<DraftState>(baseline);
  const [validation, setValidation] = useState<Record<string, string>>({});
  const form = useRef<HTMLFieldSetElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const focusRow = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    const address = form.current?.querySelector<HTMLInputElement>(`#external-target-address-${focusRow.current}`);
    focusRow.current = null;
    (address ?? addButton.current)?.focus();
  }, [draft.targets]);

  const effectiveSlug = draft.slugTouched ? draft.slug : slugify(draft.name);
  const back = () => {
    if (mutation.isPending) return;
    void navigate(
      detail ? observabilityRecordHref(base, detail.group.id) : observabilityListHref(view),
    );
  };

  // Every draft edit clears a previous validation/preview result so the operator
  // never acts on a preview that no longer matches the fields.
  const edit = (mutator: (prev: DraftState) => DraftState) => {
    if (mutation.isPending) return;
    preview.reset();
    if (mutation.isError) mutation.reset();
    if (Object.keys(validation).length) setValidation({});
    setDraft(mutator);
  };

  const set = <K extends keyof DraftState>(key: K, value: DraftState[K]) => {
    edit((prev) => ({ ...prev, [key]: value }));
  };

  const selectedExporter = useMemo(
    () => exporters.find((exporter) => exporter.id === draft.exporterId),
    [exporters, draft.exporterId],
  );

  const exporterOptions = useMemo(() => {
    const options = exporters.map((exporter) => ({
      value: exporter.id,
      label: (
        <>
          {exporter.name}
          <span className="ml-1 font-mono text-xs text-muted-foreground">
            ({exporter.slug})
          </span>
        </>
      ),
    }));
    if (detail && !options.some((option) => option.value === detail.group.exporter_id)) {
      options.push({
        value: detail.group.exporter_id,
        label: <>{detail.group.exporter_name}</>,
      });
    }
    return options;
  }, [detail, exporters]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: STATIC_TARGET_GROUPS_KEY });
    void qc.invalidateQueries({ queryKey: SERVICE_DISCOVERY_PREVIEW_KEY });
    if (detail) void qc.invalidateQueries({ queryKey: staticTargetGroupKey(detail.group.id) });
  };

  const mutation = useApiMutation<StaticTargetGroupDetail, StaticTargetGroupRequest>({
    mutationFn: (body) =>
      detail ? updateStaticTargetGroup(detail.group.id, body) : createStaticTargetGroup(body),
    onSuccess: (saved) => {
      invalidate();
      notify(
        "success",
        detail
          ? t("observability.externalTargets.updated", { defaultValue: "Target group updated" })
          : t("observability.externalTargets.created", { defaultValue: "Target group created" }),
      );
      void navigate(observabilityRecordHref(base, saved.group.id));
    },
  });

  const preview = useApiMutation<StaticTargetGroupPreviewResponse, StaticTargetGroupRequest>({
    mutationFn: (body) => previewStaticTargetGroup(body),
  });

  const saving = mutation.isPending;
  const failure = mutation.error ?? preview.error;
  const submitted = mutation.error ? mutation.variables : preview.variables;
  const fieldErrors = failure?.fields && submitted ? targetFieldErrors(failure.fields, submitted, t) : validation;
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;
  const errorSummary = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (saving || !errorSummary.current) return;
    const invalid = form.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    const target = invalid ?? (fieldErrors.targets && !draft.targets.length ? addButton.current : null);
    (target ?? errorSummary.current).focus();
  }, [failure, validation, fieldErrors.targets, saving, draft.targets.length]);

  type ParsedLabels =
    | { ok: true; labels: Record<string, unknown> | null }
    | { ok: false; error: string };

  const parseLabels = (raw: string): ParsedLabels => {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, labels: null };
    const error = t("observability.sd.labelsInvalid");
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error };
      }
      for (const [key, value] of Object.entries(parsed)) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
          return { ok: false, error: t("observability.externalTargets.labelNameInvalid", { key }) };
        }
        if (typeof value !== "string") {
          return { ok: false, error: t("observability.externalTargets.labelValueInvalid", { key }) };
        }
      }
      return { ok: true, labels: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, error };
    }
  };

  const buildBody = (): StaticTargetGroupRequest | null => {
    const errors: Record<string, string> = {};
    const name = draft.name.trim();
    if (!name) {
      errors.name = t("observability.externalTargets.nameRequired", {
        defaultValue: "Name is required.",
      });
    }
    if (!effectiveSlug) {
      errors.slug = t("observability.externalTargets.slugRequired", {
        defaultValue: "Slug must contain letters or digits.",
      });
    }
    if (!draft.exporterId) {
      errors.exporter_id = t("observability.externalTargets.exporterRequired", {
        defaultValue: "Select an exporter profile.",
      });
    }

    let defaultPort: number | null = null;
    if (draft.defaultPort.trim()) {
      const parsed = Number(draft.defaultPort);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        errors.default_port = t("observability.externalTargets.defaultPortInvalid", {
          defaultValue: "Port must be a whole number between 1 and 65535.",
        });
      } else {
        defaultPort = parsed;
      }
    }

    const groupLabels = parseLabels(draft.labels);
    if (!groupLabels.ok) errors.labels = groupLabels.error;

    const targets: StaticTargetRequest[] = [];
    const seen = new Set<string>();
    draft.targets.forEach((target, index) => {
      const address = target.address.trim();
      if (!address) {
        errors[`targets.${index}.address`] = t("observability.externalTargets.addressRequired", {
          defaultValue: "Every target needs an address.",
        });
        return;
      }
      const identity = address.toLocaleLowerCase();
      if (seen.has(identity)) {
        errors[`targets.${index}.address`] = t("observability.externalTargets.duplicateAddress", {
          address,
          defaultValue:
            "Duplicate address `{{address}}` in this group. Each target must be listed once.",
        });
        return;
      }
      seen.add(identity);
      const targetLabels = parseLabels(target.labels);
      if (!targetLabels.ok) {
        errors[`targets.${index}.labels`] = targetLabels.error;
        return;
      }
      targets.push({
        address,
        labels: targetLabels.labels ?? undefined,
        enabled: target.enabled,
      });
    });
    if (draft.targets.length === 0) {
      errors.targets ??= t("observability.externalTargets.targetsRequired", {
        defaultValue: "Add at least one target address.",
      });
    }

    setValidation(errors);
    if (Object.keys(errors).length > 0) return null;
    return {
      name,
      slug: effectiveSlug,
      exporter_id: draft.exporterId,
      description: draft.description.trim() || null,
      owner: draft.owner.trim() || null,
      scheme: draft.scheme,
      default_port: defaultPort,
      metrics_path: draft.metricsPath.trim() || null,
      job: draft.job.trim() || null,
      labels: groupLabels.ok ? (groupLabels.labels ?? {}) : {},
      enabled: draft.enabled,
      targets,
    };
  };

  const submit = () => {
    if (!canSubmit) return;
    const body = buildBody();
    if (!body) return;
    preview.reset();
    mutation.mutate(body);
  };

  const runPreview = () => {
    if (mutation.isPending || preview.isPending) return;
    const body = buildBody();
    if (!body) return;
    if (mutation.isError) mutation.reset();
    preview.mutate(body);
  };

  const canSubmit =
    !!draft.name.trim() &&
    !!effectiveSlug &&
    !!draft.exporterId &&
    draft.targets.length > 0 &&
    draft.targets.every((target) => !!target.address.trim()) &&
    !mutation.isPending;

  const addTarget = () => {
    focusRow.current = draft.targets.length;
    const target = newTarget();
    edit((prev) => ({ ...prev, targets: [...prev.targets, target] }));
  };

  const removeTarget = (index: number) => {
    focusRow.current = Math.min(index, draft.targets.length - 2);
    edit((prev) => ({
      ...prev,
      targets: prev.targets.filter((_, position) => position !== index),
    }));
  };

  const updateTarget = <K extends keyof TargetDraft>(key: string, field: K, value: TargetDraft[K]) => {
    edit((prev) => ({
      ...prev,
      targets: prev.targets.map((target) =>
        target.key === key ? { ...target, [field]: value } : target,
      ),
    }));
  };

  const errorBanner = mutation.isError || hasFieldErrors
    ? (
        <div
          ref={errorSummary}
          tabIndex={-1}
          role="alert"
          className="text-sm font-medium text-status-negative [overflow-wrap:anywhere]"
        >
          {fieldErrors.targets ?? t(mutation.isError
            ? saveFailureKey(mutation.error.status, hasFieldErrors)
            : "observability.externalTargets.validationFailed")}
        </div>
      )
    : undefined;

  return (
    <EntityEditorPage
      scope="routed"
      title={t(
        detail
          ? "observability.externalTargets.editTitle"
          : "observability.externalTargets.createTitle",
        {
          defaultValue: detail
            ? "Edit external target group"
            : "New external target group",
        },
      )}
      description={t("observability.externalTargets.dialogDescription", {
        defaultValue:
          "Prometheus endpoints that are not inventory hosts. No host labels are added.",
      })}
      onBack={back}
      backLabel={t("back")}
      onCancel={back}
      cancelLabel={t("cancel")}
      onSave={submit}
      saveLabel={t(detail ? "save" : "create")}
      saving={saving}
      saveDisabled={!canSubmit}
      dirty={JSON.stringify(draft) !== JSON.stringify(baseline)}
      dirtyMessage={t("editor.unsavedChanges")}
      error={errorBanner}
    >
      <fieldset ref={form} disabled={saving} className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField
            htmlFor="external-target-name"
            label={t("observability.externalTargets.name", { defaultValue: "Name" })}
            required
            error={fieldErrors.name}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-name"
                className="text-sm"
                value={draft.name}
                onChange={(event) => set("name", event.target.value)}
              />
            </FormFieldControl>
          </FormField>
          <FormField
            htmlFor="external-target-slug"
            label={t("observability.source.slug", { defaultValue: "Slug" })}
            required
            error={fieldErrors.slug}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-slug"
                className="text-sm font-mono"
                value={effectiveSlug}
                onChange={(event) => {
                  set("slug", event.target.value);
                  set("slugTouched", true);
                }}
              />
            </FormFieldControl>
          </FormField>
        </div>

        <FormSelect
          id="external-target-exporter"
          error={fieldErrors.exporter_id}
          placeholder={t("select")}
          label={t("observability.sd.exporter", { defaultValue: "Exporter" })}
          required
          value={draft.exporterId}
          disabled={saving}
          onValueChange={(value) => set("exporterId", value)}
          options={exporterOptions}
          help={t("observability.externalTargets.exporterHint", {
            defaultValue:
              "The exporter profile supplies its labels and default job; it is not applied to inventory hosts.",
          })}
          className="grid gap-1.5"
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <FormField
            htmlFor="external-target-owner"
            label={t("observability.externalTargets.owner", { defaultValue: "Owner" })}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-owner"
                className="text-sm"
                value={draft.owner}
                onChange={(event) => set("owner", event.target.value)}
                placeholder={t("observability.externalTargets.ownerPlaceholder", {
                  defaultValue: "Team or person responsible for these endpoints",
                })}
              />
            </FormFieldControl>
          </FormField>
          <FormField
            htmlFor="external-target-description"
            label={t("description", { defaultValue: "Description" })}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <textarea
                id="external-target-description"
                className="control-surface min-h-[38px] rounded-md px-3 py-2 text-sm"
                value={draft.description}
                onChange={(event) => set("description", event.target.value)}
                rows={2}
              />
            </FormFieldControl>
          </FormField>
        </div>

        <FormSection
          title={t("observability.externalTargets.scrape", { defaultValue: "Scrape settings" })}
          contentClassName="grid gap-4 sm:grid-cols-2"
        >
          <FormSelect
            id="external-target-scheme"
            label={t("observability.sd.scheme", { defaultValue: "Scheme" })}
            value={draft.scheme}
            disabled={saving}
            onValueChange={(value) => set("scheme", value)}
            options={[
              { value: "http", label: "http" },
              { value: "https", label: "https" },
            ]}
            className="grid gap-1.5"
          />
          <FormField
            htmlFor="external-target-default-port"
            label={t("observability.externalTargets.defaultPort", {
              defaultValue: "Default port (optional)",
            })}
            error={fieldErrors.default_port}
            help={t("observability.externalTargets.defaultPortHint", {
              defaultValue:
                "Appended to addresses that carry no port. Targets with their own port keep it.",
            })}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-default-port"
                type="number"
                min={1}
                max={65535}
                className="text-sm text-center font-mono"
                value={draft.defaultPort}
                onChange={(event) => set("defaultPort", event.target.value)}
                placeholder={
                  selectedExporter?.default_port != null
                    ? String(selectedExporter.default_port)
                    : undefined
                }
              />
            </FormFieldControl>
          </FormField>
          <FormField
            htmlFor="external-target-metrics-path"
            label={t("observability.sd.metricsPath", { defaultValue: "Metrics path" })}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-metrics-path"
                className="text-sm font-mono"
                value={draft.metricsPath}
                onChange={(event) => set("metricsPath", event.target.value)}
                placeholder={selectedExporter?.default_metrics_path ?? "/metrics"}
              />
            </FormFieldControl>
          </FormField>
          <FormField
            htmlFor="external-target-job"
            label={t("observability.externalTargets.job", {
              defaultValue: "Job (optional)",
            })}
            error={fieldErrors.job}
            help={t("observability.externalTargets.jobHint", {
              defaultValue: "Overrides the exporter default job for this group.",
            })}
            className="grid gap-1.5"
          >
            <FormFieldControl>
              <Input
                id="external-target-job"
                className="text-sm"
                value={draft.job}
                onChange={(event) => set("job", event.target.value)}
                placeholder={selectedExporter?.default_job}
              />
            </FormFieldControl>
          </FormField>
          <FormField
            htmlFor="external-target-labels"
            label={t("observability.externalTargets.groupLabels")}
            error={fieldErrors.labels}
            className="sm:col-span-2"
          >
            <FormFieldControl>
              <textarea
                id="external-target-labels"
                className="control-surface min-h-[64px] rounded-md px-2 py-1.5 font-mono text-xs"
                value={draft.labels}
                onChange={(event) => set("labels", event.target.value)}
                placeholder={'{ "environment": "production" }'}
                spellCheck={false}
              />
            </FormFieldControl>
          </FormField>
        </FormSection>

        <FormSection
          title={t("observability.externalTargets.targets", { defaultValue: "Targets" })}
          description={t("observability.externalTargets.targetsHint")}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              ref={addButton}
              onClick={addTarget}
              disabled={saving}
            >
              <Plus className="size-4" />
              {t("observability.externalTargets.addTarget", { defaultValue: "Add target" })}
            </Button>
          }
          contentClassName="grid gap-3"
        >
          {draft.targets.map((target, index) => (
            <fieldset
              key={target.key}
              data-testid="external-target-row"
              aria-label={t("observability.externalTargets.targetNumber", { number: index + 1 })}
              className="grid min-w-0 grid-cols-1 gap-2 rounded-md border border-border p-[min(0.75rem,12px)] @[40rem]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @[40rem]:items-end"
            >
              <FormField
                htmlFor={`external-target-address-${index}`}
                label={t("observability.externalTargets.address", { defaultValue: "Address" })}
                required
                error={fieldErrors[`targets.${index}.address`]}
                className="grid gap-1.5"
              >
                <FormFieldControl>
                  <Input
                    id={`external-target-address-${index}`}
                    className="text-sm font-mono"
                    value={target.address}
                    onChange={(event) => updateTarget(target.key, "address", event.target.value)}
                    placeholder="db:9100"
                  />
                </FormFieldControl>
              </FormField>
              <FormField
                htmlFor={`external-target-labels-${index}`}
                label={t("observability.externalTargets.targetLabels", {
                  defaultValue: "Labels (JSON)",
                })}
                error={fieldErrors[`targets.${index}.labels`]}
                className="grid gap-1.5"
              >
                <FormFieldControl>
                  <Input
                    id={`external-target-labels-${index}`}
                    className="text-sm font-mono"
                    value={target.labels}
                    onChange={(event) => updateTarget(target.key, "labels", event.target.value)}
                    placeholder={'{"dc":"eu"}'}
                  />
                </FormFieldControl>
              </FormField>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <SwitchRow label={t("enabled")} checked={target.enabled}
                  onCheckedChange={value => updateTarget(target.key, "enabled", value)} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("observability.externalTargets.removeTarget", {
                    defaultValue: "Remove target",
                  })}
                  onClick={() => removeTarget(index)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </fieldset>
          ))}
        </FormSection>

        <SwitchRow label={t("observability.externalTargets.groupEnabled")} checked={draft.enabled} onCheckedChange={value => set("enabled", value)} />

        <FormSection
          title={t("observability.externalTargets.previewTitle")}
          description={t("observability.externalTargets.previewHint")}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              ref={previewButton}
              onClick={runPreview}
              disabled={saving}
              aria-disabled={preview.isPending}
              aria-busy={preview.isPending}
            >
              <Eye className="size-4" />
              {t("observability.externalTargets.preview", { defaultValue: "Preview" })}
            </Button>
          }
          contentClassName="grid min-w-0 gap-3 empty:hidden"
        >
          {preview.isPending && <p role="status" className="text-sm">{t("loading")}</p>}
          {preview.isError && !hasFieldErrors && <SubmissionAlert trigger={previewButton}>{t("observability.externalTargets.previewFailed")}</SubmissionAlert>}
          {preview.data && (
            <>
              <p role="status" className="text-xs text-muted-foreground">
                {t("observability.targetsCount", {
                  count: preview.data.targets_count,
                  defaultValue: `${preview.data.targets_count} targets`,
                })}
              </p>
              {preview.data.groups.length === 0 ? (
                <p className="rounded-md border border-dashed border-border bg-background p-3 text-xs text-muted-foreground">
                  {t("observability.externalTargets.previewEmpty", {
                    defaultValue: "The draft renders no targets.",
                  })}
                </p>
              ) : (
                <div
                  data-testid="external-target-preview"
                  className="max-h-[26rem] overflow-auto rounded-md border border-border"
                >
                  <SdTargetGroups groups={preview.data.groups} />
                </div>
              )}
            </>
          )}
        </FormSection>
      </fieldset>
    </EntityEditorPage>
  );
};

/**
 * Routed create/edit page for a static (external) target group:
 * `/observability/external-targets/new` and `/:id/edit`.
 */
const ExternalTargetEditor = () => {
  const { id } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const groupQuery = useQuery({
    queryKey: staticTargetGroupKey(id ?? "new"),
    queryFn: () => getStaticTargetGroup(id!),
    enabled: !!id,
  });
  const detail = groupQuery.data?.group ? groupQuery.data : null;
  const exportersQuery = useQuery({
    queryKey: EXPORTERS_KEY,
    queryFn: () => listExporters(),
    staleTime: 60_000,
    enabled: !id || !!detail,
  });
  const pending = (!!id && groupQuery.isPending) || exportersQuery.isPending;
  const failed =
    (!!id && groupQuery.isError) || (exportersQuery.isError && !exportersQuery.data);
  const title = t(
    id
      ? "observability.externalTargets.editTitle"
      : "observability.externalTargets.createTitle",
    { defaultValue: id ? "Edit external target group" : "New external target group" },
  );

  if (pending || failed || (!!id && !detail)) {
    return (
      <EntityEditorPage
        scope="routed"
        title={title}
        onBack={() => {
          void navigate(observabilityListHref(view));
        }}
        backLabel={t("back")}
        cancelLabel={t("cancel")}
      >
        <PageState
          kind={pending ? "loading" : failed ? "error" : "empty"}
          title={t(
            pending
              ? "loading"
              : failed
                ? "observability.entityLoadFailed"
                : "observability.entityNotFound",
          )}
          action={
            failed ? (
              <Button
                variant="outline"
                onClick={() => {
                  void groupQuery.refetch();
                  void exportersQuery.refetch();
                }}
              >
                {t("retry")}
              </Button>
            ) : undefined
          }
        />
      </EntityEditorPage>
    );
  }

  return (
    <RequireCapability check={(permissions) => permissions.can(id ? "UPDATE" : "CREATE", "MONITORING")}>
      <ExternalTargetForm
        key={id ?? "new"}
        detail={detail}
        exporters={exportersQuery.data?.items ?? []}
      />
    </RequireCapability>
  );
};

export default ExternalTargetEditor;
