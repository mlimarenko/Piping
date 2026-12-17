import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Database,
  Download,
  FileJson,
  KeyRound,
  Loader2,
  Upload,
  X,
} from "lucide-react";

import { IS_DEMO } from "@/demo/env";
import PageChrome from "@/shared/ui-shared/PageChrome";
import FormSection from "@/shared/ui-shared/FormSection";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { Button } from "@/shared/ui-primitives/button";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import { useApiMutation } from "@/shared/api/hooks";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { notify } from "@/shared/lib/notifications";
import {
  backupSections,
  downloadBackupFile,
  exportFullBackup,
  importFullBackup,
  readBackupFile,
  type FullBackupArchive,
  type FullBackupImportAction,
  type FullBackupImportRules,
  type FullBackupSection,
  type FullBackupTablePlan,
} from "@/features/backup/backup-api";

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getArchiveSectionStats(archive: FullBackupArchive | null) {
  const stats = new Map<FullBackupSection, { tables: number; rows: number }>();
  for (const table of archive?.tables ?? []) {
    const section = table.section;
    const current = stats.get(section) ?? { tables: 0, rows: 0 };
    current.tables += 1;
    current.rows += table.rows.length;
    stats.set(section, current);
  }
  return stats;
}

function defaultImportActions(archive: FullBackupArchive): Partial<Record<FullBackupSection, FullBackupImportAction>> {
  const actions: Partial<Record<FullBackupSection, FullBackupImportAction>> = {};
  for (const section of getArchiveSectionStats(archive).keys()) {
    actions[section] = "replace";
  }
  return actions;
}

function toggleSection(sections: FullBackupSection[], section: FullBackupSection, checked: boolean) {
  if (checked) return Array.from(new Set([...sections, section]));
  return sections.filter((candidate) => candidate !== section);
}

function buildImportRules(
  importActions: Partial<Record<FullBackupSection, FullBackupImportAction>>,
): FullBackupImportRules {
  return {
    defaultAction: "skip",
    sections: importActions,
  };
}

const BackupPage = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // Entry-level decisions: exporting reads data (READ), restoring mutates
  // everything (UPDATE), and secrets ride along only with SECRET.
  const { can } = usePermissions();
  const canExportBackup = can("READ", "BACKUP", "entry");
  const canRestoreBackup = can("UPDATE", "BACKUP", "entry");
  const canExportSecrets = can("SECRET", "SECRET_VARIABLE", "entry");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chooseFileRef = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const fileRevision = useRef(0);
  useEffect(() => () => { fileRevision.current += 1; }, []);
  const [tab, setTab] = useState<string | null>(null);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exportSections, setExportSections] = useState<FullBackupSection[]>([...backupSections]);
  const [file, setFile] = useState<File | null>(null);
  const [invalidFile, setInvalidFile] = useState(false);
  const [archive, setArchive] = useState<FullBackupArchive | null>(null);
  const [importActions, setImportActions] = useState<Partial<Record<FullBackupSection, FullBackupImportAction>>>({});
  const [confirmRestore, setConfirmRestore] = useState(false);

  const exportMutation = useApiMutation({
    mutationFn: exportFullBackup,
    onSuccess: (payload) => {
      downloadBackupFile(payload);
      notify("success", t("backup.exportReady"), {
        description: t("backup.sectionStats", {
          tables: payload.tableCount,
          rows: payload.rowCount,
        }),
      });
    },
    onError: () => notify("error", t("backup.exportFailed")),
  });

  const importMutation = useApiMutation({
    mutationFn: importFullBackup,
    onSuccess: (summary) => {
      void queryClient.invalidateQueries();
      notify("success", t("backup.importApplied"), {
        description: t("backup.sectionStats", {
          tables: summary.tableCount,
          rows: summary.rowCount,
        }),
      });
    },
    onError: () => notify("error", t("backup.importFailed")),
  });

  const previewMutation = useApiMutation({ mutationFn: importFullBackup });
  const { reset: resetPreview } = previewMutation;
  const plan = previewMutation.data?.applied === false && previewMutation.data.plan?.dryRun === true
    ? previewMutation.data.plan : null;
  useEffect(() => {
    if (!canRestoreBackup) resetPreview();
  }, [canRestoreBackup, resetPreview]);

  const loadSelectedFile = async (selectedFile: File | null) => {
    const revision = ++fileRevision.current;
    // Detach the observer so a late response cannot restore an obsolete plan.
    resetPreview();
    setFile(selectedFile);
    setInvalidFile(false);
    setArchive(null);
    setImportActions({});
    if (!selectedFile) return;
    try {
      const parsedArchive = await readBackupFile(selectedFile);
      if (revision !== fileRevision.current) return;
      setArchive(parsedArchive);
      setImportActions(defaultImportActions(parsedArchive));
    } catch {
      if (revision !== fileRevision.current) return;
      setInvalidFile(true);
    }
  };

  const archiveSectionStats = getArchiveSectionStats(archive);
  const selectedImportSections = Array.from(archiveSectionStats.keys()).filter(
    (section) => (importActions[section] ?? "skip") !== "skip",
  );
  const canPreview = !IS_DEMO && canRestoreBackup && !!archive && selectedImportSections.length > 0 && !importMutation.isPending;
  const canRestore = canPreview && !!plan && confirmRestore && !previewMutation.isPending;

  // Restore-only entry must land on the workflow it can actually run.
  const availableTabs = [
    ...(canExportBackup
      ? [{ value: "export", label: t("backup.exportTab"), icon: Download }]
      : []),
    ...(canRestoreBackup
      ? [{ value: "import", label: t("backup.importTab"), icon: Upload }]
      : []),
  ];
  const activeTab = tab && availableTabs.some((item) => item.value === tab)
    ? tab
    : availableTabs[0]?.value;

  const previewTableColumns = useMemo<Column<FullBackupTablePlan>[]>(
    () => [
      {
        key: "name",
        label: t("backup.previewTable.name"),
        className: "text-foreground",
      },
      {
        key: "action",
        label: t("backup.previewTable.action"),
        className: "text-muted-foreground",
        render: (row) => t(`backup.actions.${row.action}`),
      },
      { key: "inserts", label: t("backup.previewTable.inserts") },
      { key: "updates", label: t("backup.previewTable.updates") },
      { key: "deletes", label: t("backup.previewTable.deletes") },
      { key: "unchanged", label: t("backup.previewTable.unchanged") },
    ],
    [t],
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageChrome title={t("backup.title")} description={t("backup.description")} />

      <Tabs value={activeTab} onValueChange={next => {
        if (importMutation.isPending) return;
        if (!availableTabs.some((item) => item.value === next)) return;
        setTab(next);
      }}>
        <SectionTabs aria-label={t("backup.title")} items={availableTabs} />

        {canExportBackup && (
        <TabsContent value="export" className="space-y-4">
          <FormSection title={t("backup.fullArchive")} description={t("backup.fullArchiveDescription")} contentClassName="@container">
            <div className="grid gap-2 @[34rem]:grid-cols-2 @[52rem]:grid-cols-3">
              {backupSections.map((item) => (
                <label
                  key={item}
                  className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md py-2 hover:bg-accent @[34rem]:px-3"
                >
                  <Checkbox
                    checked={exportSections.includes(item)}
                    onCheckedChange={(value) => setExportSections((current) => toggleSection(current, item, !!value))}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-foreground">
                      {t(`backup.coverage.${item}`)}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {t(`backup.coverageHint.${item}`)}
                    </span>
                  </span>
                </label>
              ))}
            </div>

            <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-md bg-muted p-[min(0.75rem,12px)] has-[:disabled]:cursor-not-allowed">
              <Checkbox
                checked={canExportSecrets && includeSecrets}
                disabled={!canExportSecrets}
                onCheckedChange={(value) => { if (canExportSecrets) setIncludeSecrets(!!value); }}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="flex items-center gap-2 text-sm text-foreground">
                  <KeyRound className="h-3.5 w-3.5 text-status-warning" />
                  {t("backup.includeSecrets")}
                </span>
                <span className="mt-1 block text-sm text-muted-foreground">
                  {t("backup.includeSecretsHint")}
                </span>
                {!canExportSecrets && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {t("backup.includeSecretsDenied")}
                  </span>
                )}
              </span>
            </label>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                disabled={IS_DEMO || exportMutation.isPending || exportSections.length === 0}
                onClick={() =>
                  exportMutation.mutate({
                    // Re-check at submit: the right can be revoked while the form is open.
                    includeSecrets: canExportSecrets && includeSecrets,
                    selection: { sections: exportSections },
                  })
                }
              >
                {exportMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {t("backup.generate")}
              </Button>
              <span className="text-sm text-muted-foreground">{t(IS_DEMO ? "backup.demoExport" : "backup.formatHint")}</span>
            </div>
          </FormSection>
        </TabsContent>
        )}

        {canRestoreBackup && (
        <TabsContent value="import" className="space-y-4">
          <FormSection>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              disabled={importMutation.isPending}
              className="hidden"
              onChange={(event) => {
                const selected = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (selected) void loadSelectedFile(selected);
              }}
            />
            <div className="flex min-w-0 flex-col items-start gap-3">
              <p className="max-w-prose text-sm text-muted-foreground">{t(IS_DEMO ? "backup.demoRestore" : "backup.acceptsJson")}</p>
              {file && (
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                  <FileJson className="size-4" aria-hidden />
                  <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">{file.name}</span>
                  <span className="text-sm text-muted-foreground">({formatFileSize(file.size)})</span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("backup.clearFile")}
                    disabled={importMutation.isPending}
                    onClick={() => {
                      void loadSelectedFile(null);
                      chooseFileRef.current?.focus();
                    }}
                  >
                    <X className="size-4" aria-hidden />
                  </Button>
                </div>
              )}
              {invalidFile && <p role="alert" className="text-sm text-status-negative">{t("backup.invalidFile")}</p>}
              {file && !archive && !invalidFile && <p role="status" className="text-sm">{t("loading")}</p>}
              <Button
                ref={chooseFileRef}
                variant={archive ? "outline" : "default"}
                disabled={importMutation.isPending}
                onClick={() => fileInputRef.current?.click()}
              >
                {t("backup.chooseFile")}
              </Button>
            </div>
          </FormSection>

          {archive ? (
            <FormSection contentClassName="@container">
              <div className="mb-3 space-y-1">
                <h2 className="text-base font-semibold text-foreground">{t("backup.archivePreview")}</h2>
                <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  <time dateTime={archive.createdAt}>{new Date(archive.createdAt).toLocaleString()}</time>
                  <span>{archive.version}{archive.schemaVersion ? ` · ${t("backup.schema")} ${archive.schemaVersion}` : ""}</span>
                </p>
              </div>

              <dl className="grid gap-x-4 gap-y-3 @[27rem]:grid-cols-3">
                <div>
                  <dt className="text-sm text-muted-foreground">{t("backup.tables")}</dt>
                  <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">{archive.tableCount}</dd>
                </div>
                <div>
                  <dt className="text-sm text-muted-foreground">{t("backup.rows")}</dt>
                  <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">{archive.rowCount}</dd>
                </div>
                <div>
                  <dt className="text-sm text-muted-foreground">{t("backup.secrets")}</dt>
                  <dd className="mt-1 flex items-center gap-2 text-sm text-foreground">
                    {archive.includeSecrets ? <KeyRound className="h-4 w-4 text-status-warning" /> : <Database className="h-4 w-4" />}
                    {archive.includeSecrets ? t("backup.secretsIncluded") : t("backup.secretsExcluded")}
                  </dd>
                </div>
              </dl>

              {!archive.includeSecrets ? (
                <div className="mt-4 rounded-md bg-muted p-3 text-sm text-foreground">
                  <div className="mb-1 flex items-center gap-2 font-medium text-status-warning">
                    <AlertTriangle className="h-4 w-4" />
                    {t("backup.restoreBlockedTitle")}
                  </div>
                  {t("backup.restoreBlockedDescription")}
                </div>
              ) : null}

              <div className="mt-4">
                <div className="border-b border-border/50 px-3 py-2 text-sm font-medium text-foreground">
                  {t("backup.importRules")}
                </div>
                <div className="divide-y divide-border/40">
                  {Array.from(archiveSectionStats.entries()).map(([section, stats]) => (
                    <div key={section} className="grid gap-3 py-2 @[34rem]:grid-cols-[1fr_15rem] @[34rem]:items-center @[34rem]:px-3">
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-foreground">{t(`backup.coverage.${section}`)}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {t("backup.sectionStats", { tables: stats.tables, rows: stats.rows })}
                        </div>
                      </div>
                      <FormSelect<FullBackupImportAction>
                        disabled={importMutation.isPending || !canRestoreBackup}
                        aria-label={t(`backup.coverage.${section}`)}
                        value={importActions[section] ?? "skip"}
                        onValueChange={(value) => {
                          resetPreview();
                          setImportActions((current) => ({
                            ...current,
                            [section]: value,
                          }));
                        }}
                        options={(["replace", "delete", "skip"] as const).map((value) => ({
                          value,
                          label: t(`backup.actions.${value}`),
                        }))}
                      />
                    </div>
                  ))}
                </div>
              </div>

              {archive.includeSecrets ? null : (
                <div className="mt-2 text-xs text-muted-foreground">{t("backup.partialWithoutSecretsHint")}</div>
              )}
            </FormSection>
          ) : null}

          {plan ? (
            <FormSection>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-foreground">
                    {t("backup.previewTitle")}
                  </h2>
                  <p role="status" className="mt-1 text-sm text-muted-foreground">
                    {t("backup.previewCurrent")}
                  </p>
                </div>
                {plan.hasDestructiveChanges ? (
                  <div className="rounded-md bg-muted px-2 py-1 text-xs text-status-negative">
                    {t("backup.destructiveChanges")}
                  </div>
                ) : null}
              </div>
              <dl className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-x-4 gap-y-3">
                {[
                  ["tables", plan.tableCount],
                  [
                    "inserts",
                    plan.tables.reduce((sum, table) => sum + table.inserts, 0),
                  ],
                  [
                    "updates",
                    plan.tables.reduce((sum, table) => sum + table.updates, 0),
                  ],
                  [
                    "deletes",
                    plan.tables.reduce((sum, table) => sum + table.deletes, 0),
                  ],
                  [
                    "unchanged",
                    plan.tables.reduce((sum, table) => sum + table.unchanged, 0),
                  ],
                ].map(([key, value]) => (
                  <div key={key} className="min-w-0">
                    <dt className="break-words text-sm text-muted-foreground">
                      {t(`backup.previewStats.${key}`)}
                    </dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
              {plan.warnings.length > 0 ? (
                <div className="mt-3 rounded-md bg-muted p-3 text-sm text-foreground">
                  <div className="mb-1 flex items-center gap-2 font-medium text-status-warning">
                    <AlertTriangle className="h-4 w-4" />
                    {t("backup.previewWarnings")}
                  </div>
                  <ul className="space-y-1">
                    {plan.warnings.map((warning) => (
                      <li key={`${warning.scope}:${warning.name}:${warning.code}`}>{warning.message}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <DataTable
                tableId="backup.preview"
                className="mt-4"
                columns={previewTableColumns}
                data={plan.tables}
                getRowKey={(row) => row.name}
                virtualizeRows={false}
                density="compact"
              />
              <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-md bg-muted p-[min(0.75rem,12px)]">
                <Checkbox
                  checked={confirmRestore}
                  onCheckedChange={(value) => setConfirmRestore(!!value)}
                  className="mt-0.5"
                />
                <span className="min-w-0 text-sm text-foreground">
                  <span className="block font-medium">{t("backup.confirmRestore")}</span>
                  <span className="mt-1 block text-muted-foreground">{t("backup.confirmRestoreHint")}</span>
                </span>
              </label>
            </FormSection>
          ) : null}

          {!IS_DEMO && file && !invalidFile && (
            <div className="@container flex flex-wrap items-center gap-3">
              <Button
                className="@max-[15rem]:w-full @max-[15rem]:px-2"
                ref={previewButton}
                variant={plan ? "outline" : "default"}
                disabled={!canPreview}
                aria-disabled={!canPreview || previewMutation.isPending}
                aria-busy={previewMutation.isPending}
                onClick={() => {
                  if (!canPreview || !archive || previewMutation.isPending) return;
                  setConfirmRestore(false);
                  previewMutation.mutate({
                    payload: archive,
                    dryRun: true,
                    confirmFullRestore: false,
                    selection: { sections: selectedImportSections },
                    rules: buildImportRules(importActions),
                  });
                }}
              >
                {previewMutation.isPending && <Loader2 className="size-3.5 animate-spin" />}
                {t("backup.preview")}
              </Button>
              <Button
                className="@max-[15rem]:w-full @max-[15rem]:px-2"
                variant={canRestore ? "destructive" : "outline"}
                aria-busy={importMutation.isPending}
                disabled={!canRestore}
                onClick={() => {
                  if (!canRestore || !previewMutation.variables) return;
                  resetPreview();
                  importMutation.mutate({
                    ...previewMutation.variables,
                    dryRun: false,
                    confirmFullRestore: true,
                  });
                }}
              >
                {importMutation.isPending && <Loader2 className="size-3.5 animate-spin" />}
                {t("backup.restore")}
              </Button>
              {previewMutation.isError || (previewMutation.isSuccess && !plan) ? (
                <SubmissionAlert trigger={previewButton}>{t("backup.previewFailed")}</SubmissionAlert>
              ) : !plan && !importMutation.isPending && (
                <span className="text-sm text-muted-foreground">{t("backup.previewRequiredHint")}</span>
              )}
            </div>
          )}
        </TabsContent>
        )}
      </Tabs>
    </div>
  );
};

export default BackupPage;
