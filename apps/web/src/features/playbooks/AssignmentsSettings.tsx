import { useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useServerTable, type ServerTableListParams } from "@/shared/ui-shared/useServerTable";
import { Button } from "@/shared/ui-primitives/button";
import { DialogFooter } from "@/shared/ui-primitives/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle } from "@/shared/ui-primitives/alert-dialog";
import PageState from "@/shared/ui-shared/PageState";
import CatalogEmptyState from "@/shared/ui-shared/CatalogEmptyState";
import { PageActions } from "@/shared/ui-shared/PageChrome";
import { createPlaybookAssignment, updatePlaybookAssignment, deletePlaybookAssignment, listPlaybookAssignments, listJobTemplates, listPlaybookTargetSets, previewPlaybookTargetSet, type PlaybookAssignment } from "./api";
import { assignmentReturnFlowDraft, assignmentForm, assignmentRequest } from "./assignmentFormModel";
import { useTargetSetReturnFlow } from "./targetSetReturnFlow";
import { targetSetEditorNewHref } from "./playbookEditorRoutes";
import { AssignmentDialog } from "./AssignmentDialog";
import { AssignmentsPanel } from "./AssignmentsPanel";
import { TargetPreview } from "./PlaybookPanelUi";
import { PLAYBOOK_ASSIGNMENTS_TABLE_CONFIG } from "./tableConfig";
import { usePlaybookScopeEntities } from "./usePlaybookScopeEntities";
import { useTargetSetPreview } from "./useTargetSetPreview";
import { EditorNotice } from "./PlaybookFormFields";

type Params = Parameters<typeof listPlaybookAssignments>[0] & ServerTableListParams;

export function AssignmentsSettings() {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const client = useQueryClient();
  const { returnFlow, openTargetSets } = useTargetSetReturnFlow(assignmentReturnFlowDraft);
  const searchId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [restored, setRestored] = useState(Boolean(returnFlow));
  const [baseline, setBaseline] = useState(() => returnFlow?.draft.baseline ?? assignmentForm());
  const [editingId, setEditingId] = useState<string | null>(returnFlow?.draft.editingId ?? null);
  const [open, setOpen] = useState(Boolean(returnFlow));
  const [form, setForm] = useState(() => returnFlow
    ? { ...returnFlow.draft.form, targetSetId: returnFlow.targetSetId || returnFlow.draft.form.targetSetId }
    : assignmentForm());
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState<PlaybookAssignment | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);

  const table = returnFlow?.draft.table;
  const assignments = useServerTable<PlaybookAssignment, Params>({
    listFn: listPlaybookAssignments, queryKey: ["playbooks", "assignments"], ...PLAYBOOK_ASSIGNMENTS_TABLE_CONFIG,
    pageSizeDefault: table?.pageSize ?? 100, initialState: table,
  });
  const jobs = useQuery({ queryKey: ["playbooks", "job-templates"], queryFn: () => listJobTemplates({ limit: 100, offset: 0 }), enabled: can("READ", "PLAYBOOK_JOB_TEMPLATE") });
  const targets = useQuery({ queryKey: ["playbooks", "target-sets", "assignment"], queryFn: () => listPlaybookTargetSets({ limit: 100, offset: 0 }), enabled: can("READ", "PLAYBOOK_TARGET_SET") });
  const targetSetPreview = useTargetSetPreview(open ? form.targetSetId : "", can("READ", "PLAYBOOK_TARGET_SET"));
  const preview = useQuery({ queryKey: ["playbooks", "target-set-preview", previewId], queryFn: () => previewPlaybookTargetSet(previewId ?? "", 50), enabled: Boolean(previewId) && can("READ", "PLAYBOOK_TARGET_SET") });
  const scopes = usePlaybookScopeEntities(t("playbooks.page.scope.global"), open || (assignments.query.data?.items.length ?? 0) > 0);
  const jobsById = useMemo(() => new Map((jobs.data?.items ?? []).map(item => [item.id, item])), [jobs.data]);
  const targetsById = useMemo(() => new Map((targets.data?.items ?? []).map(item => [item.id, item])), [targets.data]);
  const refresh = () => { void client.invalidateQueries({ queryKey: ["playbooks", "assignments"] }); };
  const save = useApiMutation({
    mutationFn: (body: ReturnType<typeof assignmentRequest>) => editingId ? updatePlaybookAssignment(editingId, body) : createPlaybookAssignment(body),
    onSuccess: (saved, body) => {
      refresh();
      if (saved.job_template_id !== body.job_template_id || saved.target_set_id !== body.target_set_id || (saved.name || null) !== (body.name || null) || saved.scope_kind !== body.scope_kind || (saved.scope_id || null) !== (body.scope_id || null) || saved.priority !== body.priority || saved.enabled !== body.enabled || saved.visible !== body.visible || saved.executable !== body.executable || saved.quick_action_enabled !== body.quick_action_enabled) {
        setError(t("playbooks.assignment.notSaved", { defaultValue: "The server did not apply all changes. Review the saved assignment before retrying." }));
        return;
      }
      setOpen(false); setError(undefined);
    },
    onError: () => setError(t("unknownError")),
  });
  const remove = useApiMutation({ mutationFn: (id: string) => deletePlaybookAssignment(id), onSuccess: () => { setDeleting(null); setError(undefined); refresh(); }, onError: () => setError(t("unknownError")) });
  const start = (item?: PlaybookAssignment) => {
    const initial = assignmentForm(item);
    setRestored(false);
    setEditingId(item?.id ?? null);
    setBaseline(initial);
    setForm(initial);
    setError(undefined);
    setOpen(true);
  };

  const createTargetSet = () => {
    if (!can("CREATE", "PLAYBOOK_TARGET_SET")) return;
    const draft = assignmentReturnFlowDraft({ editingId, form, baseline, table: {
      search: assignments.search, columnFilters: assignments.columnFilters, sort: assignments.sortState,
      page: assignments.page, pageSize: assignments.pageSize,
    } });
    if (!draft) return setError(t("playbooks.assignment.invalid"));
    openTargetSets(targetSetEditorNewHref(), draft);
  };
  const denied = !can("READ", "PLAYBOOK_JOB_TEMPLATE") || !can("READ", "PLAYBOOK_TARGET_SET");
  const failedReference = denied ? undefined : [jobs, targets].find(query => query.isError);
  const referencesUnavailable = denied || !!failedReference || jobs.isPending || targets.isPending;
  const missingSelection = (
    (!!form.jobTemplateId && !jobsById.has(form.jobTemplateId)) || (!!form.targetSetId && !targetsById.has(form.targetSetId))
  );
  const referenceError = denied ? t("playbooks.assignment.referencesUnavailable")
    : missingSelection && !referencesUnavailable ? t("playbooks.assignment.selectionUnavailable") : undefined;
  const submit = () => {
    if (referencesUnavailable || missingSelection || save.isPending) return;
    try { setError(undefined); save.mutate(assignmentRequest(form)); } catch { setError(t("playbooks.assignment.invalid", { defaultValue: "Select a job, target set and scope, and enter a valid priority." })); }
  };
  return <div className="flex min-h-0 flex-1 flex-col gap-4">
    {can("CREATE", "PLAYBOOK_ASSIGNMENT") && <PageActions>
      <Button ref={!editingId ? trigger : undefined} onClick={() => start()} disabled={referencesUnavailable}>
        <Plus className="size-4" aria-hidden />{t("create")}
      </Button>
    </PageActions>}
    {!open && <EditorNotice message={denied ? referenceError : undefined} failed={failedReference} focusId={searchId} />}
    <p className="text-sm text-muted-foreground">{t("playbooks.assignment.hostLaunch")}</p>
    <AssignmentsPanel assignments={assignments.query.data?.items ?? []} loading={assignments.query.isPending}
      error={assignments.query.isError ? assignments.query.error : undefined} onRetry={assignments.refresh}
      sortState={assignments.sortState} onSortChange={assignments.setSortState}
      columnFilters={assignments.columnFilters} onColumnFilterChange={assignments.setColumnFilter}
      pagination={{ page: assignments.page, pageSize: assignments.pageSize, total: assignments.query.data?.total ?? 0, onPageChange: assignments.setPage, onPageSizeChange: assignments.setPageSize }}
      playbookById={jobsById} targetSetById={targetsById} scopeEntities={scopes} onEdit={start} onDelete={setDeleting}
      onPreview={item => setPreviewId(item.target_set_id)} runPending={false} search={assignments.search} onSearchChange={assignments.setSearch}
      searchId={searchId} restoredRow={editingId ? { id: editingId, trigger } : undefined}
      emptyState={<CatalogEmptyState emptyTitle={t("playbooks.page.empty.assignments")} description={t("playbooks.page.emptyHints.assignments")}
        filtered={!!assignments.debouncedSearch.trim() || Object.keys(assignments.columnFilters).length > 0}
        onReset={() => {
          assignments.setSearch("");
          for (const key of Object.keys(assignments.columnFilters)) assignments.setColumnFilter(key, []);
          document.getElementById(searchId)?.focus();
        }} />} />
    {previewId && !open && (preview.isPending ? <PageState kind="loading" title={t("loading")} /> : preview.data ? <TargetPreview preview={preview.data} /> : <PageState kind="error" title={t("playbooks.page.preview.failed")} />)}
    <AssignmentDialog open={open} editing={editingId !== null} form={form} onFormChange={setForm}
      dirty={JSON.stringify(form) !== JSON.stringify(baseline)} restoredTrigger={restored ? trigger : undefined}
      playbooks={jobs.data?.items ?? []} allTargetSets={targets.data?.items ?? []} referencesUnavailable={referencesUnavailable}
      failedReference={failedReference} missingSelection={missingSelection}
      targetSetPreview={targetSetPreview} onCreateTargetSet={can("CREATE", "PLAYBOOK_TARGET_SET") ? createTargetSet : undefined}
      scopeEntities={scopes} onOpenChange={setOpen} onSubmit={submit} submitting={save.isPending} error={referenceError ?? error} />
    <AlertDialog open={Boolean(deleting)} onOpenChange={value => { if (!value && !remove.isPending) setDeleting(null); }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t("delete")}</AlertDialogTitle><AlertDialogDescription>{t("playbooks.assignment.deleteConfirm", { defaultValue: "Delete assignment {{name}}?", name: deleting?.name || deleting?.id })}</AlertDialogDescription></AlertDialogHeader>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><AlertDialogCancel disabled={remove.isPending}>{t("cancel")}</AlertDialogCancel><AlertDialogAction disabled={remove.isPending} onClick={event => { event.preventDefault(); if (deleting) remove.mutate(deleting.id); }}>{t("delete")}</AlertDialogAction></DialogFooter></AlertDialogContent></AlertDialog>
  </div>;
}
