import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Copy, FileCode2, Folder, FolderPlus, Loader2, MoreHorizontal, Plus, Upload, X } from "lucide-react";

import { ApiError } from "@/shared/api/client";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import PageChrome from "@/shared/ui-shared/PageChrome";
import { useUnsavedChangesGuard } from "@/shared/ui-shared/useUnsavedChangesGuard";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { SiteRunnerField, useSelectableSiteRunners, type SiteRunnerSelection } from "@/shared/site-runners";
import EmptyState from "@/shared/ui-shared/EmptyState";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { Tabs, TabsList, TabsTrigger } from "@/shared/ui-primitives/tabs";
import TabStrip from "@/shared/ui-shared/TabStrip";
import { Input } from "@/shared/ui-primitives/input";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SectionLinks from "@/shared/ui-shared/SectionLinks";
import TextEntryDialog from "@/shared/ui-shared/TextEntryDialog";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/shared/ui-primitives/sheet";
import { DialogHeader, DialogFooter } from "@/shared/ui-primitives/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle } from "@/shared/ui-primitives/alert-dialog";
import { cn } from "@/shared/lib/utils";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import { IS_DEMO } from "@/demo/env";

import CodeEditor from "@/shared/ui-shared/CodeEditor";
import {
  addFile,
  buildFileTree,
  draftIssue,
  filesEqual,
  filesToDraft,
  isPlaybookDocument,
  isPlaybookFilePath,
  nextFilePath,
  playbookEntrypoints,
  projectRevisionQueryKey,
  shortGitCommit,
  removeProjectPath,
  renameProjectPath,
  revisionChanges,
  updateFile,
  validProjectPath,
  type ProjectFileDraft,
  type ProjectFileTreeNode,
} from "@/features/playbooks/projectFilesModel";
import { changeProjectRevision, forkProject, getProject, getProjectRevision, getProjectSourceAuthority, listExecutionEnvironments, syncProject, updateProject } from "@/features/playbooks/api";
import type { Project, ProjectRevision } from "@/features/playbooks/api";
import { newProjectCredential, projectFormFromProject, projectIsSystemReadOnly, projectSettingsApplied, projectUpdateSource, validProjectForm, type ProjectForm } from "./projectFormModel";
import FormField from "@/shared/ui-shared/FormField";
import { ProjectAuthFields } from "./ProjectAuthFields";
import { useProjectAuthOptions } from "./useProjectAuthOptions";
import { PLAYBOOK_TAB_ROUTES } from "@/features/playbooks/playbookNavigation";
import { PROJECT_WORKSPACE_SECTIONS, projectSectionHref } from "./projectRoutes";
import { isPlaybookReturnEntry, PLAYBOOK_RETURN_PARAM, playbookReturnEntryState, playbookReturnHref, usePlaybookReturnBack, withPlaybookReturn } from "./playbookDetailRoutes";
import { useDefaultExecutionEnvironment } from "./useDefaultExecutionEnvironment";
import { jobTemplateEditorNewForProjectHref } from "./playbookEditorRoutes";
import { formatDateTime } from "./playbookPageFormat";

const FILES_QUERY_KEY = projectRevisionQueryKey;

/** One pending text entry over the file tree or the Git revision. */
type FilesEntryRequest =
  | { kind: "rename"; path: string; value: string }
  | { kind: "folder"; value: string }
  | { kind: "fork"; value: string };

/** Names the pending entry for the shared text dialog; one shape per case. */
function ProjectFilesEntryDialog({ request, onSubmit, onOpenChange }: Readonly<{
  request: FilesEntryRequest;
  onSubmit: (value: string) => string | undefined;
  onOpenChange: (open: boolean) => void;
}>) {
  const { t } = useTranslation();
  const copy = {
    rename: {
      title: t("playbooks.page.projects.workspace.rename", { defaultValue: "Rename" }),
      label: t("playbooks.page.projects.workspace.renamePrompt", { defaultValue: "New relative path" }),
      submitLabel: t("save"),
    },
    folder: {
      title: t("playbooks.page.projects.workspace.addFolder", { defaultValue: "Add folder" }),
      label: t("playbooks.page.projects.workspace.folderPrompt", { defaultValue: "Folder relative path" }),
      submitLabel: t("add"),
    },
    fork: {
      title: t("playbooks.page.projects.workspace.fork", { defaultValue: "Create editable copy" }),
      label: t("playbooks.page.projects.workspace.forkName", { defaultValue: "Copy name" }),
      submitLabel: t("create"),
    },
  }[request.kind];
  return (
    <TextEntryDialog
      title={copy.title}
      label={copy.label}
      defaultValue={request.value}
      submitLabel={copy.submitLabel}
      onSubmit={onSubmit}
      onOpenChange={onOpenChange}
    />
  );
}

function ProjectUploadButton({ onUpload }: Readonly<{ onUpload: (file: File) => void }>) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const label = t("playbooks.page.projects.workspace.upload", { defaultValue: "Upload binary file" });
  return <><Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={() => input.current?.click()}><Upload aria-hidden="true" /></Button><Input ref={input} className="sr-only" type="file" tabIndex={-1} aria-label={label} onChange={(event) => { const file = event.target.files?.[0]; if (file) onUpload(file); event.target.value = ""; }} /></>;
}

/** Copies the exact commit while the row shows only its short form. */
function CopyCommitButton({ commit }: Readonly<{ commit: string }>) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  const Icon = copied ? Check : Copy;
  return <Button
    type="button"
    variant="ghost"
    size="icon-xs"
    aria-label={copied ? t("playbooks.gitSource.commitCopied", { defaultValue: "Commit copied" }) : t("playbooks.gitSource.copyCommit", { defaultValue: "Copy full commit" })}
    title={commit}
    onClick={() => { void writeBrowserClipboardText(commit).then(() => { setCopied(true); window.clearTimeout(reset.current); reset.current = window.setTimeout(() => setCopied(false), 1200); }, () => undefined); }}
  ><Icon aria-hidden="true" /></Button>;
}

function FileTreeNode({
  node,
  selectedFileId,
  onSelect,
  editable,
  onRename,
  onDelete,
  onAddToFolder,
}: Readonly<{
  node: ProjectFileTreeNode;
  selectedFileId: string | null;
  onSelect: (fileId: string) => void;
  editable: boolean;
  onRename: (path: string) => void;
  onDelete: (path: string) => void;
  onAddToFolder: (path: string) => void;
}>) {
  const [open, setOpen] = useState(true);
  const { t } = useTranslation();
  const actions = editable ? <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" aria-label={t("playbooks.page.projects.workspace.treeActions", { defaultValue: "Actions for {{path}}", path: node.path })}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">{node.kind === "folder" && <DropdownMenuItem onSelect={() => onAddToFolder(node.path)}>{t("playbooks.page.projects.workspace.addToFolder", { defaultValue: "Add file to {{path}}", path: node.path })}</DropdownMenuItem>}<DropdownMenuItem onSelect={() => onRename(node.path)}>{t("playbooks.page.projects.workspace.rename", { defaultValue: "Rename" })}</DropdownMenuItem><DropdownMenuItem data-variant="destructive" onSelect={() => onDelete(node.path)}>{t("delete")}</DropdownMenuItem></DropdownMenuContent></DropdownMenu> : null;
  if (node.kind === "folder") {
    return (
      <li>
        <div className="flex items-center"><button
          type="button"
          aria-label={node.path}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-accent/40"
          onClick={() => setOpen((prev) => !prev)}
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
          <Folder className="size-3.5 shrink-0" />
          <span className="truncate font-mono">{node.name}</span>
        </button>{actions}</div>
        {open && (
          <ul className="ml-3 border-l border-border pl-2">
            {node.children.map((child) => (
              <FileTreeNode
                key={child.fileId ?? `${child.kind}:${child.path}`}
                node={child}
                selectedFileId={selectedFileId}
                onSelect={onSelect}
                editable={editable}
                onRename={onRename}
                onDelete={onDelete}
                onAddToFolder={onAddToFolder}
              />
            ))}
          </ul>
        )}
      </li>
    );
  }
  return (
    <li>
      <div className="flex items-center"><button
        type="button"
        aria-label={node.path}
        aria-current={node.fileId === selectedFileId ? "true" : undefined}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent/40",
          node.fileId === selectedFileId ? "bg-accent text-foreground" : "text-muted-foreground",
        )}
        onClick={() => node.fileId && onSelect(node.fileId)}
      >
        <FileCode2 className="size-3.5 shrink-0" />
        <span className="truncate font-mono">{node.name}</span>
      </button>{actions}</div>
    </li>
  );
}

function ProjectFilesEditor({
  project,
  initialFiles,
  revision,
  returnHref,
}: Readonly<{
  project: Project;
  initialFiles: ProjectFileDraft[];
  revision: ProjectRevision | null;
  returnHref: string;
}>) {
  const { t, i18n } = useTranslation();
  const { can, scopeKey } = usePermissions();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [baseline, setBaseline] = useState<ProjectFileDraft[]>(() => initialFiles);
  const [baseRevision, setBaseRevision] = useState(revision?.revision_id ?? null);
  const [draft, setDraft] = useState<ProjectFileDraft[]>(() => initialFiles);
  const [selectedId, setSelectedId] = useState<string | null>(initialFiles[0]?.id ?? null);
  const [openIds, setOpenIds] = useState<string[]>(() => initialFiles[0] ? [initialFiles[0].id] : []);
  const tabNodes = useRef(new Map<string, HTMLButtonElement>());
  const tabFallback = useRef<HTMLDivElement>(null);
  const fileActions = useRef<HTMLButtonElement>(null);
  const restoreTabFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreTabFocus.current) return;
    restoreTabFocus.current = false;
    (selectedId ? tabNodes.current.get(selectedId) : tabFallback.current)?.focus();
  }, [openIds, selectedId]);
  const [treeOpen, setTreeOpen] = useState(false);
  const [folders, setFolders] = useState<string[]>([]);
  const [treeError, setTreeError] = useState("");
  const [deletePath, setDeletePath] = useState<string | null>(null);
  const [reloadConfirm, setReloadConfirm] = useState(false);
  const [entry, setEntry] = useState<FilesEntryRequest | null>(null);

  const [saveError, setSaveError] = useState<unknown>(null);
  const builtinReadOnly = projectIsSystemReadOnly(project);
  const [settings, setSettings] = useState<ProjectForm>(() => projectFormFromProject(project));
  const settingsFieldId = useId();
  const authOptions = useProjectAuthOptions();
  const [environmentId, setEnvironmentId] = useState("");
  const [environmentChooserOpen, setEnvironmentChooserOpen] = useState(false);
  const [selectedRunner, setSelectedRunner] = useState<SiteRunnerSelection | null>(null);
  const [actionError, setActionError] = useState("");
  const gitSource = project.source.kind === "git" ? project.source : null;
  const activeSection = PROJECT_WORKSPACE_SECTIONS.find(({ section }) => location.pathname.endsWith(`/${section}`))?.section ?? "files";
  const sourceSection = activeSection === "source";
  const sectionNavigation = {
    replace: true,
    preventScrollReset: true,
    state: isPlaybookReturnEntry(location.state, returnHref) ? playbookReturnEntryState(returnHref) : undefined,
  };
  const usesHttpsCredential = gitSource?.auth.kind === "https_basic" || gitSource?.auth.kind === "https_bearer";
  const canDelegateReference = usesHttpsCredential && can("EXECUTE", "SECRET_VARIABLE") && can("DELEGATE_CREDENTIALS", "SECRET_VARIABLE");
  const canSyncProject = gitSource !== null && can("UPDATE", "PLAYBOOK_PROJECT") && can("EXECUTE_NATIVE", "PLAYBOOK_PROJECT") &&
    can("READ", "PLAYBOOK_EXECUTION_ENVIRONMENT");
  const checkSourceAuthority = sourceSection && canSyncProject && usesHttpsCredential && !canDelegateReference;
  const sourceAuthority = useQuery({
    queryKey: ["playbooks", "project", project.id, "source-authority", scopeKey, project.updated_at],
    queryFn: ({ signal }) => getProjectSourceAuthority(project.id, signal),
    enabled: checkSourceAuthority,
    retry: false,
  });
  const projectOwnedCredential = checkSourceAuthority && !sourceAuthority.isError && sourceAuthority.data?.credential_provisioned === true;
  const canUseGitCredential = gitSource?.auth.kind === "anonymous" || (gitSource?.auth.kind === "ssh_record"
    ? can("DELEGATE_CREDENTIALS", "CONFIG_CONTEXT")
    : projectOwnedCredential || canDelegateReference);
  const canFetchRevision = canSyncProject && canUseGitCredential;
  const canChooseSiteRunner = sourceSection && canFetchRevision && can("EXECUTE_NATIVE", "SITE_RUNNER");
  const runnerChoices = useSelectableSiteRunners(canChooseSiteRunner);
  const showSiteRunner = selectedRunner !== null ||
    (canChooseSiteRunner && (runnerChoices.isError || (runnerChoices.data?.length ?? 0) > 0));
  const canUseRunner = selectedRunner === null ||
    (canChooseSiteRunner && !runnerChoices.isFetching && !runnerChoices.isError &&
      runnerChoices.data?.some(runner => runner.runner_id === selectedRunner.runner_id &&
        runner.generation === selectedRunner.generation) === true);
  const sourceAuthorityUnavailable = checkSourceAuthority && sourceAuthority.isError
    && !(sourceAuthority.error instanceof ApiError && sourceAuthority.error.status === 403);
  const defaultEnvironment = useDefaultExecutionEnvironment(sourceSection && canFetchRevision && environmentId === "");
  const environmentAbsent = environmentId === "" && defaultEnvironment.isError;
  const showEnvironmentChooser = environmentChooserOpen || environmentAbsent;
  const environments = useQuery({ queryKey: ["playbooks", "execution-environments"], queryFn: () => listExecutionEnvironments({ limit: 100, offset: 0 }), enabled: sourceSection && canFetchRevision && showEnvironmentChooser });
  const enabledEnvironments = (environments.data?.items ?? []).filter(env => env.enabled);
  const chosenEnvironment = environmentId ? enabledEnvironments.find(env => env.id === environmentId) ?? null : null;
  const serverEnvironment = environmentId === "" && defaultEnvironment.data
    ? { id: defaultEnvironment.data.id, name: defaultEnvironment.data.name } : null;
  const effectiveEnvironment = chosenEnvironment ?? serverEnvironment;
  const effectiveEnvironmentId = effectiveEnvironment?.id ?? "";
  const usingServerDefault = environmentId === "" && serverEnvironment !== null;
  const canUseEnvironment = effectiveEnvironment !== null && !defaultEnvironment.isPending && !environments.isFetching;
  const verifiedRevision = can("READ", "PLAYBOOK_PROJECT_REVISION") && revision?.project_id === project.id && revision.revision_id === baseRevision
    ? revision : null;
  const entrypoints = useMemo(() => sourceSection && gitSource && verifiedRevision
    ? playbookEntrypoints(verifiedRevision.entries) : [], [sourceSection, gitSource, verifiedRevision]);
  const settingsDestinationChanged = gitSource !== null && settings.sourceKind === "git" && settings.url.trim() !== gitSource.url;
  const settingsUsesHttpsCredential = settings.sourceKind === "git" && (settings.authKind === "https_basic" || settings.authKind === "https_bearer");
  const settingsNeedsReplacement = settingsDestinationChanged && settingsUsesHttpsCredential && !settings.newCredentialValue.trim();
  const settingsMutation = useMutation({
    mutationFn: (submitted: ProjectForm) => {
      const newCredential = newProjectCredential(submitted);
      return updateProject(project.id, {
        name: submitted.name.trim(),
        description: submitted.description.trim() || null,
        source: projectUpdateSource(submitted),
        ...(newCredential && { new_credential: newCredential }),
      });
    },
    onSuccess: (updated, submitted) => {
      queryClient.setQueryData(["playbooks", "project", project.id], updated);
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "projects"] });
      if (!projectSettingsApplied(submitted, updated)) {
        setSettings((current) => current === submitted ? { ...current, newCredentialValue: "" } : current);
        setActionError(t("playbooks.page.projects.workspace.settingsNotApplied", { defaultValue: "Some project settings were not applied. Your changes are preserved." }));
        return;
      }
      setSettings((current) => current === submitted ? projectFormFromProject(updated) : current);
      if ((updated.current_revision_id ?? null) !== baseRevision) {
        setBaseRevision(updated.current_revision_id ?? null);
        setBaseline([]);
        setDraft([]);
        setSelectedId(null);
        setOpenIds([]);
        setFolders([]);
        setSaveError(null);
      }
      setActionError("");
    },
    onError: (_, submitted) => {
      setActionError(t("playbooks.page.projects.workspace.settingsFailed", { defaultValue: "Could not update project settings." }));
      setSettings((current) => current === submitted ? { ...current, newCredentialValue: "" } : current);
    },
  });
  /** Names the acquisition failure the operator can fix; the captured revision stays untouched. */
  const describeSyncFailure = (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.status === 502 && error.reasonCode === "endpoint_runner_unavailable") {
        return t("playbooks.page.projects.workspace.syncRunnerUnavailable");
      }
      if (error.status === 400 && error.reasonCode === "endpoint_runner_disabled") {
        return t("playbooks.page.projects.workspace.syncRunnerDisabled");
      }
      if (error.reasonCode === "acquisition_image_unavailable") return t("playbooks.gitSource.imageUnavailable");
      if (error.reasonCode === "acquisition_revision_rejected") return t("playbooks.gitSource.revisionRejected");
      if (error.status === 403) return t("playbooks.gitSource.fetchForbidden");
      if (error.status === 409) return t("playbooks.gitSource.conflict");
      if (error.reasonCode === "authentication_failed") return t("playbooks.page.projects.workspace.syncAuthFailed", { defaultValue: "Git rejected the credentials. Check the login, token or key." });
      if (error.reasonCode === "host_key_rejected") return t("playbooks.page.projects.workspace.syncHostKeyRejected");
      if (error.reasonCode === "reference_not_found") return t("playbooks.page.projects.workspace.syncReferenceNotFound", { defaultValue: "Check the branch, tag or commit: it is invalid or was not found." });
      if (error.reasonCode === "transport_unavailable") return t("playbooks.page.projects.workspace.syncTransportUnavailable");
      if (error.reasonCode === "unsupported_repository_tree") return t("playbooks.page.projects.workspace.syncUnsupportedTree");
      if (error.reasonCode === "snapshot_limit_exceeded") return t("playbooks.page.projects.workspace.syncSnapshotLimit");
    }
    return t("playbooks.page.projects.workspace.syncFailed", { defaultValue: "Sync failed. Reload the project before retrying if it changed." });
  };
  const sync = useMutation({
    retry: false,
    mutationFn: (runner: SiteRunnerSelection | null) => syncProject(project.id, {
      base_revision_id: baseRevision,
      execution_environment_id: effectiveEnvironmentId,
      ...(runner && { outbound_runner: runner }),
    }),
    onSuccess: (result) => {
      const files = filesToDraft(result.entries);
      setBaseRevision(result.revision_id);
      setBaseline(files);
      setDraft(files);
      setSelectedId(files[0]?.id ?? null);
      setOpenIds(files[0] ? [files[0].id] : []);
      setActionError("");
      queryClient.setQueryData(FILES_QUERY_KEY(project.id, result.revision_id), result);
      queryClient.setQueryData(["playbooks", "project", project.id], { ...project, current_revision_id: result.revision_id });
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "projects"] });
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "catalog"] });
    },
    onError: (error, runner) => {
      if (runner && error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) {
        void runnerChoices.refetch();
      }
    },
  });
  const fork = useMutation({ mutationFn: (name: string) => forkProject(project.id, { revision_id: baseRevision!, name }), onSuccess: (result) => { void queryClient.invalidateQueries({ queryKey: ["playbooks", "projects"] }); void navigate(projectSectionHref(result.id, "files")); }, onError: () => setActionError(t("playbooks.page.projects.workspace.forkFailed", { defaultValue: "Could not fork this revision." })) });
  const save = useMutation({
    retry: false,
    mutationFn: ({ submitted, base }: { submitted: ProjectFileDraft[]; base: string }) => changeProjectRevision(project.id, { base_revision_id: base, changes: revisionChanges(baseline, submitted) }),
    onSuccess: (result, { submitted }) => {
      const saved = filesToDraft(result.entries).map((file) => ({ ...file, id: submitted.find((item) => item.path === file.path)?.id ?? file.id }));
      setBaseRevision(result.revision_id);
      setBaseline(saved);
      setDraft((current) => filesEqual(current, submitted) ? saved : current);
      setFolders([]);
      setSaveError(null);
      queryClient.setQueryData(FILES_QUERY_KEY(project.id, result.revision_id), result);
      queryClient.setQueryData(["playbooks", "project", project.id], { ...project, current_revision_id: result.revision_id });
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "projects"] });
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "catalog"] });
    },
    onError: setSaveError,
  });
  const reload = useMutation({
    mutationFn: async () => {
      const latest = await getProject(project.id);
      return { latest, revision: latest.current_revision_id ? await getProjectRevision(project.id, latest.current_revision_id) : null };
    },
    onSuccess: ({ latest, revision: latestRevision }) => {
      const files = filesToDraft(latestRevision?.entries ?? []);
      setBaseRevision(latestRevision?.revision_id ?? null);
      setBaseline(files); setDraft(files); setFolders([]);
      setSelectedId(files[0]?.id ?? null); setOpenIds(files[0] ? [files[0].id] : []);
      setSaveError(null);
      setActionError("");
      setSettings(projectFormFromProject(latest));
      queryClient.setQueryData(["playbooks", "project", project.id], latest);
    },
    onError: setSaveError,
  });
  const isManual = project.source.kind === "editable";
  const canEditFiles = isManual && can("UPDATE", "PLAYBOOK_PROJECT") && can("CREATE", "PLAYBOOK_PROJECT_REVISION");
  const editable = canEditFiles && !save.isPending && !reload.isPending;
  const dirty = isManual && (!filesEqual(draft, baseline) || folders.length > 0);
  const { allowExit, confirmExit, discardDialog } = useUnsavedChangesGuard(dirty, save.isPending);
  const issue = draftIssue(draft);
  const selected = draft.find((file) => file.id === selectedId) ?? null;
  const saveStatus = saveError instanceof ApiError ? saveError.status : null;
  const canCreateJob = can("CREATE", "PLAYBOOK_JOB_TEMPLATE");
  const canForkProject = baseRevision !== null && can("READ", "PLAYBOOK_PROJECT") && can("CREATE", "PLAYBOOK_PROJECT") && can("READ", "PLAYBOOK_PROJECT_REVISION");
  const savedPlaybookHref = isManual && canCreateJob && !dirty && verifiedRevision && selected &&
    selected.symlinkTarget === undefined && selected.bytes === undefined &&
    isPlaybookFilePath(selected.path) && isPlaybookDocument(selected.content)
    ? jobTemplateEditorNewForProjectHref(project.id, {
      revisionId: verifiedRevision.revision_id,
      entrypoint: selected.path,
      returnHref: location.pathname + location.search,
    }) : null;

  const back = usePlaybookReturnBack(returnHref);

  const selectFile = (id: string) => {
    setSelectedId(id);
    setOpenIds((current) => current.includes(id) ? current : [...current, id]);
    setTreeOpen(false);
  };

  const onAdd = (folder = "") => {
    const scoped = folder ? draft.filter((file) => file.path.startsWith(`${folder}/`)).map((file) => ({ ...file, path: file.path.slice(folder.length + 1) })) : draft;
    const path = `${folder ? `${folder}/` : ""}${nextFilePath(scoped)}`;
    const next = addFile(draft, path);
    setDraft(next);
    const created = next.at(-1);
    if (created) selectFile(created.id);
  };

  const onDelete = (path: string) => {
    const next = removeProjectPath(draft, path);
    setDraft(next);
    setFolders((current) => current.filter((folder) => folder !== path && !folder.startsWith(`${path}/`)));
    setOpenIds((current) => current.filter((fileId) => next.some((file) => file.id === fileId)));
    if (selectedId && !next.some((file) => file.id === selectedId)) {
      if (next[0]) selectFile(next[0].id);
      else setSelectedId(null);
    }
  };

  const pathTaken = (path: string) => draft.some((file) => file.path === path || path.startsWith(`${file.path}/`)) || folders.includes(path) || draft.some((file) => file.path.startsWith(`${path}/`)) || folders.some((folder) => folder.startsWith(`${path}/`));
  const pathConflict = t("playbooks.page.projects.workspace.pathConflict", { defaultValue: "That path is invalid or already exists." });
  const onRename = (path: string) => {
    setEntry({ kind: "rename", path, value: path });
  };
  const onAddFolder = () => {
    setEntry({ kind: "folder", value: "" });
  };
  // Applies the pending entry. Returning a message keeps the dialog open with
  // the typed draft and that error; renaming to the current path just closes it.
  const submitEntry = (value: string): string | undefined => {
    if (!entry) return undefined;
    if (entry.kind === "rename") {
      const path = entry.path;
      if (value === path) return undefined;
      if (!validProjectPath(value) || value.startsWith(`${path}/`) || pathTaken(value)) return pathConflict;
      const renamed = renameProjectPath(draft, path, value);
      if (renamed === draft && draft.some((file) => file.path === path || file.path.startsWith(`${path}/`))) return pathConflict;
      setDraft(renamed);
      setFolders((current) => current.map((folder) => folder === path || folder.startsWith(`${path}/`) ? value + folder.slice(path.length) : folder));
      setTreeError("");
      return undefined;
    }
    if (entry.kind === "folder") {
      if (!validProjectPath(value) || pathTaken(value)) return pathConflict;
      setFolders((current) => [...current, value]);
      setTreeError("");
      return undefined;
    }
    if (fork.isPending) return undefined;
    fork.mutate(value.trim());
    return undefined;
  };
  const tree = buildFileTree(draft, folders);
  const treeNodes = tree.map((node) => <FileTreeNode key={node.fileId ?? node.path} node={node} selectedFileId={selectedId} onSelect={selectFile} editable={editable} onRename={onRename} onDelete={setDeletePath} onAddToFolder={onAdd} />);
  const upload = (file: File) => {
    if (!validProjectPath(file.name) || pathTaken(file.name)) {
      setTreeError(pathConflict);
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setTreeError(t("playbooks.page.projects.workspace.uploadFailed", { defaultValue: "Could not read the selected file." }));
    reader.onload = () => {
      if (!(reader.result instanceof ArrayBuffer)) return;
      const next = addFile(draft, file.name);
      const created = next.at(-1);
      if (!created) return;
      setDraft((current) => {
        if (current.some((item) => item.path === file.name)) return current;
        return [...current, { ...created, bytes: new Uint8Array(reader.result as ArrayBuffer) }];
      });
      selectFile(created.id);
      setTreeError("");
    };
    reader.readAsArrayBuffer(file);
  };
  const download = (file: ProjectFileDraft) => {
    const bytes = file.bytes ? new Uint8Array(file.bytes) : new TextEncoder().encode(file.content);
    const url = URL.createObjectURL(new Blob([bytes.buffer], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.path.split("/").at(-1) || "download";
    link.click();
    URL.revokeObjectURL(url);
  };
  const closeTab = (id: string) => {
    const remaining = openIds.filter((item) => item !== id);
    restoreTabFocus.current = true;
    setOpenIds(remaining);
    if (selectedId === id) setSelectedId(remaining.at(-1) ?? null);
  };

  const issueMessage = (() => {
    if (issue === "blankPath") {
      return t("playbooks.page.projects.files.pathRequired", { defaultValue: "File path is required." });
    }
    if (issue === "invalidPath") return t("playbooks.page.projects.files.invalidPath", { defaultValue: "Use a safe relative path without empty, dot or parent segments." });
    if (issue === "duplicatePath") {
      return t("playbooks.page.projects.files.duplicatePath", {
        defaultValue: "Two files share this path.",
      });
    }
    return "";
  })();

  const treeToolbar = editable ? <div className="flex items-center gap-1 border-b border-border pb-2">
    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("playbooks.page.projects.files.add", { defaultValue: "Add file" })} onClick={() => onAdd()}><Plus aria-hidden="true" /></Button>
    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("playbooks.page.projects.workspace.addFolder", { defaultValue: "Add folder" })} onClick={onAddFolder}><FolderPlus aria-hidden="true" /></Button>
    <ProjectUploadButton onUpload={upload} />
  </div> : null;
  const guardedBack = () => { if (dirty && !allowExit.current) confirmExit(back); else back(); };
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-2 overflow-hidden">
      <PageChrome title={project.name} description={sourceSection ? undefined : gitSource?.url ?? t(`playbooks.catalog.source.${project.source.kind}`)} actions={<Button type="button" variant="ghost" size="sm" disabled={save.isPending} onClick={guardedBack}><ArrowLeft aria-hidden="true" />{t("back")}</Button>} />
      {discardDialog}
      {entry ? <ProjectFilesEntryDialog request={entry} onSubmit={submitEntry} onOpenChange={(open) => { if (!open) setEntry(null); }} /> : null}
      <AlertDialog open={deletePath !== null} onOpenChange={(open) => { if (!open) setDeletePath(null); }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t("playbooks.page.projects.workspace.deleteTitle", { defaultValue: "Delete project files?" })}</AlertDialogTitle><AlertDialogDescription>{t("playbooks.page.projects.workspace.confirmDelete", { defaultValue: "Delete {{path}} and everything inside it?", path: deletePath ?? "" })}</AlertDialogDescription></AlertDialogHeader><DialogFooter><AlertDialogCancel>{t("cancel")}</AlertDialogCancel><AlertDialogAction onClick={() => { if (deletePath) onDelete(deletePath); }}>{t("delete")}</AlertDialogAction></DialogFooter></AlertDialogContent></AlertDialog>
      <AlertDialog open={reloadConfirm} onOpenChange={setReloadConfirm}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t("playbooks.page.projects.workspace.reloadDiscard", { defaultValue: "Discard and reload" })}</AlertDialogTitle><AlertDialogDescription>{t("playbooks.page.projects.workspace.discardReload", { defaultValue: "Discard your draft and reload the current revision?" })}</AlertDialogDescription></AlertDialogHeader><DialogFooter><AlertDialogCancel>{t("cancel")}</AlertDialogCancel><AlertDialogAction onClick={() => reload.mutate()}>{t("playbooks.page.projects.workspace.reloadDiscard", { defaultValue: "Discard and reload" })}</AlertDialogAction></DialogFooter></AlertDialogContent></AlertDialog>
      <SectionLinks label={t("playbooks.page.projects.title")} activeValue={activeSection} linkOptions={sectionNavigation}
        items={PROJECT_WORKSPACE_SECTIONS.map(({ section, labelKey }) => {
          const href = projectSectionHref(project.id, section);
          return { value: section, label: t(labelKey), to: returnHref === PLAYBOOK_TAB_ROUTES.projects ? href : withPlaybookReturn(href, returnHref) };
        })} />
      {actionError && <div role="alert" className="flex items-center gap-2 text-destructive">{actionError}<Button variant="outline" onClick={() => setReloadConfirm(true)}>{t("playbooks.page.projects.workspace.reloadDiscard", { defaultValue: "Discard and reload" })}</Button></div>}
      {activeSection === "jobs" ? canCreateJob && <ActionGroup><Button asChild variant="outline"><Link to={jobTemplateEditorNewForProjectHref(project.id)}>{t("playbooks.page.projects.workspace.createJob")}</Link></Button></ActionGroup> : sourceSection ? <div className="flex min-w-0 flex-col items-start gap-3">
        {gitSource ? <>
          <p className="min-w-0 [overflow-wrap:anywhere]">{gitSource.url} · {gitSource.reference}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {verifiedRevision?.source_commit_oid && <>
              <span className="text-muted-foreground">{t("playbooks.gitSource.commit")}</span>
               <code className="font-mono" title={verifiedRevision.source_commit_oid}>{shortGitCommit(verifiedRevision.source_commit_oid)}</code>
              <CopyCommitButton commit={verifiedRevision.source_commit_oid} />
              <span className="text-muted-foreground">{t("playbooks.gitSource.lastSync")}</span>
              <time dateTime={verifiedRevision.created_at}>{formatDateTime(verifiedRevision.created_at, i18n.language)}</time>
            </>}
          </div>
          {!baseRevision && <p className="text-sm text-muted-foreground">{t("playbooks.page.projects.noRevision")}</p>}
        </> : <p className="text-sm text-muted-foreground">{t("playbooks.page.projects.manualSource")}</p>}
        {IS_DEMO && <p role="note">{t("playbooks.page.projects.workspace.syntheticSourceNotice", { defaultValue: "Demo only: sync and fork use synthetic content and do not contact Git." })}</p>}
        {gitSource && (canFetchRevision ? (
          <div className="flex w-full max-w-xl flex-col gap-2">
            {showSiteRunner && <SiteRunnerField
              value={selectedRunner}
              enabled={canChooseSiteRunner}
              disabled={sync.isPending}
              hint={t("playbooks.gitSource.siteRunnerHint")}
              onChange={(runner) => {
                setSelectedRunner(runner && { runner_id: runner.runner_id, generation: runner.generation });
                sync.reset();
              }}
            />}
            {environmentAbsent && <p role="status" className="text-sm text-status-warning">
              {t("playbooks.managedLaunch.environmentAbsent")}
            </p>}
            {showEnvironmentChooser
              ? environments.isError ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-status-warning">
                {t("playbooks.gitSource.environmentLoadFailed")}<Button variant="outline" onClick={() => void environments.refetch()}>{t("retry")}</Button>
              </div> : environments.isPending ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p>
                : enabledEnvironments.length === 0 ? <p role="status" className="text-sm text-muted-foreground">{t("playbooks.gitSource.environmentEmpty")}</p>
                  : <div className="min-w-0 flex-1 basis-56 max-sm:basis-full">
                    <FormSelect label={t("playbooks.page.fields.executionEnvironment")} value={chosenEnvironment?.id ?? ""}
                      onValueChange={setEnvironmentId} disabled={sync.isPending} options={enabledEnvironments.map(env => ({ value: env.id, label: env.name }))} />
                  </div>
              : <div className="flex flex-wrap items-center gap-2">
                {effectiveEnvironment ? <>
                  <span className="text-sm text-foreground">{effectiveEnvironment.name}</span>
                  {usingServerDefault && <span className="text-xs text-muted-foreground">{t("playbooks.managedLaunch.environmentDefault")}</span>}
                  <Button type="button" variant="outline" size="sm" disabled={sync.isPending}
                    onClick={() => setEnvironmentChooserOpen(true)}>{t("playbooks.managedLaunch.environmentChoose")}</Button>
                </> : <p role="status" className="text-sm text-muted-foreground">{t("playbooks.managedLaunch.environmentLoading")}</p>}
              </div>}
          </div>
        ) : checkSourceAuthority && sourceAuthority.isPending
          ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p>
          : sourceAuthorityUnavailable
            ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-status-warning">
              {t("playbooks.gitSource.credentialAuthorityFailed")}
              <Button variant="outline" onClick={() => void sourceAuthority.refetch()}>{t("retry")}</Button>
            </div>
            : <p className="text-sm text-muted-foreground">{t("playbooks.gitSource.fetchForbidden")}</p>)}
        {gitSource && sync.isError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {describeSyncFailure(sync.error)}
          {sync.error instanceof ApiError && sync.error.status === 409 && sync.error.reasonCode !== "acquisition_revision_rejected" && <Button variant="outline" disabled={reload.isPending} onClick={() => { sync.reset(); reload.mutate(); }}>{t("refresh")}</Button>}
        </div>}
        {verifiedRevision?.source_commit_oid && entrypoints.length === 0 && <p className="text-sm text-muted-foreground">{t("playbooks.gitSource.noEntrypoint")}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {verifiedRevision?.source_commit_oid && entrypoints.length > 0 && canCreateJob
            ? <Button asChild><Link to={jobTemplateEditorNewForProjectHref(project.id, {
              revisionId: verifiedRevision.revision_id, environmentId: canUseEnvironment ? effectiveEnvironmentId : "", returnHref: location.pathname + location.search,
            })}>{t("playbooks.gitSource.chooseEntrypoint")}</Link></Button>
            : gitSource && canFetchRevision && <Button type="button" disabled={!canUseEnvironment || !canUseRunner || sync.isPending} onClick={() => sync.mutate(selectedRunner)}>
              {t(sync.isPending ? "playbooks.gitSource.fetchingRevision" : "playbooks.gitSource.fetchRevision")}
            </Button>}
          {verifiedRevision?.source_commit_oid && entrypoints.length > 0 && canCreateJob && canFetchRevision && <Button type="button" variant="outline" disabled={!canUseEnvironment || !canUseRunner || sync.isPending} onClick={() => sync.mutate(selectedRunner)}>
            {t(sync.isPending ? "playbooks.gitSource.fetchingRevision" : "playbooks.gitSource.fetchRevision")}
          </Button>}
          {canForkProject && <Button variant="outline" disabled={fork.isPending} onClick={() => setEntry({ kind: "fork", value: "" })}>{t("playbooks.page.projects.workspace.fork", { defaultValue: "Fork revision" })}</Button>}
        </div>
      </div> : activeSection === "settings" ? <fieldset disabled={builtinReadOnly || !can("UPDATE", "PLAYBOOK_PROJECT")} className="grid max-w-xl gap-3">
        {builtinReadOnly && <p className="text-xs text-muted-foreground">{t("playbooks.page.projects.workspace.builtinReadOnly", { defaultValue: "This is the built-in catalog project. Its source, files and job definitions are product-owned; configure targets and the execution environment on a job instead." })}</p>}
        <FormField label={t("name")} htmlFor={`${settingsFieldId}-name`}><Input id={`${settingsFieldId}-name`} value={settings.name} onChange={(e) => setSettings((p) => ({ ...p, name: e.target.value }))} /></FormField>
        <FormField label={t("playbooks.page.fields.description")} htmlFor={`${settingsFieldId}-description`}><Input id={`${settingsFieldId}-description`} value={settings.description} onChange={(e) => setSettings((p) => ({ ...p, description: e.target.value }))} /></FormField>
        {settings.sourceKind === "git" && <>
          <FormField label={t("playbooks.page.projects.scmUrl")} htmlFor={`${settingsFieldId}-scm-url`} error={settingsNeedsReplacement ? t("playbooks.page.projects.workspace.destinationChangeRequiresToken", { defaultValue: "A host or repository change requires a new access token." }) : undefined}><Input id={`${settingsFieldId}-scm-url`} value={settings.url} onChange={(e) => setSettings((p) => ({ ...p, url: e.target.value }))} /></FormField>
          <FormField label={t("playbooks.page.projects.ref")} htmlFor={`${settingsFieldId}-ref`}><Input id={`${settingsFieldId}-ref`} value={settings.reference} onChange={(e) => setSettings((p) => ({ ...p, reference: e.target.value }))} /></FormField>
          <ProjectAuthFields form={settings} onChange={setSettings} options={authOptions} disabled={!can("UPDATE", "PLAYBOOK_PROJECT")} credentialMode="edit" />
        </>}
        {!builtinReadOnly && can("UPDATE", "PLAYBOOK_PROJECT") && <Button disabled={settingsMutation.isPending || !validProjectForm(settings) || settingsNeedsReplacement} onClick={() => settingsMutation.mutate(settings)}>{t("save")}</Button>}
      </fieldset> : <>
      <ActionGroup className="text-xs text-muted-foreground">
        <Sheet open={treeOpen} onOpenChange={setTreeOpen}>
          <SheetTrigger asChild><Button variant="outline" size="sm" className="md:hidden">{t("playbooks.page.projects.workspace.browseFiles", { defaultValue: "Browse files" })}</Button></SheetTrigger>
          <SheetContent side="left" className="flex w-full flex-col gap-2" aria-describedby={undefined}>
            <DialogHeader><SheetTitle>{t("playbooks.page.projects.workspace.files", { defaultValue: "Files" })}</SheetTitle></DialogHeader>
            {treeToolbar}
            {treeError && <p role="alert" className="text-sm text-destructive">{treeError}</p>}
            <ul>{treeNodes}</ul>
          </SheetContent>
        </Sheet>
        {canEditFiles ? <Button type="button" size="sm" disabled={!editable || !dirty || !!issue || !baseRevision || revisionChanges(baseline, draft).length === 0 || saveStatus === 409} onClick={() => { if (baseRevision) save.mutate({ submitted: draft, base: baseRevision }); }}>{t(save.isPending ? "saving" : "save")}</Button> : <span role="status">{t("playbooks.page.projects.workspace.readOnly")}</span>}
        {savedPlaybookHref && <Button asChild variant="outline" size="sm"><Link to={savedPlaybookHref}>{t("playbooks.page.projects.workspace.createJob")}</Link></Button>}
      </ActionGroup>
      {saveError != null && <ActionGroup role="alert" className="text-sm text-destructive">
        <span>{t(saveStatus === 409 ? "playbooks.page.projects.workspace.conflict"
          : saveStatus === 403 ? "playbooks.author.saveForbidden" : "playbooks.page.projects.workspace.saveFailed")}</span>
        {saveStatus === 409 && <Button type="button" variant="outline" disabled={reload.isPending} onClick={() => setReloadConfirm(true)}>{t("playbooks.page.projects.workspace.reloadDiscard")}</Button>}
      </ActionGroup>}
      {treeError && !treeOpen && <p role="alert" className="text-sm text-destructive">{treeError}</p>}
      <div className="flex min-h-0 min-w-0 flex-1 gap-2 overflow-hidden">
        <aside className="hidden min-h-0 w-60 shrink-0 flex-col gap-2 border-r border-border pr-2 md:flex" aria-label={t("playbooks.page.projects.workspace.files", { defaultValue: "Files" })}>
          {treeToolbar}
          <ul className="min-h-0 flex-1 overflow-y-auto">{treeNodes}</ul>
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div ref={tabFallback} tabIndex={-1} aria-label={t("playbooks.page.projects.workspace.openFiles", { defaultValue: "Open files" })} className="flex min-w-0 items-center">
            <Tabs value={selectedId ?? ""} onValueChange={selectFile} className="min-w-0 flex-1">
              <TabStrip className="min-w-0">
                <TabsList aria-label={t("playbooks.page.projects.workspace.openFiles", { defaultValue: "Open files" })}>
                  {openIds.map((id) => {
                    const file = draft.find((item) => item.id === id);
                    return file ? <div key={id} className="relative flex shrink-0 items-center">
                      <TabsTrigger value={id} id={`file-tab-${id}`} ref={(node) => { if (node) tabNodes.current.set(id, node); else tabNodes.current.delete(id); }} aria-controls={`file-panel-${id}`} className="!max-w-[min(16rem,calc(100cqi-16px))] !pr-[48px]">
                        <span className="truncate" data-tab-label title={file.path}>{file.path}</span>
                      </TabsTrigger>
                      <Button type="button" variant="ghost" size="icon-sm" className="absolute right-0 z-10 !h-[44px] !w-[44px] !min-h-[44px] !min-w-[44px] rounded-sm hover:text-destructive" aria-label={t("playbooks.page.projects.workspace.closeFile", { defaultValue: "Close {{path}}", path: file.path })} onClick={() => closeTab(id)}><X aria-hidden="true" /></Button>
                    </div> : null;
                  })}
                </TabsList>
              </TabStrip>
            </Tabs>
            {selected && (
              <DropdownMenu><DropdownMenuTrigger asChild><Button ref={fileActions} type="button" size="icon-sm" variant="ghost" className="max-h-[44px] max-w-[44px]" aria-label={t("playbooks.page.projects.workspace.fileActions", { defaultValue: "File actions" })}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
                  if (document.activeElement && document.activeElement !== document.body) return;
                  event.preventDefault();
                  fileActions.current?.focus();
                }}>
                  {selected.symlinkTarget === undefined && <DropdownMenuItem onSelect={() => download(selected)}>{t("playbooks.page.projects.workspace.download", { defaultValue: "Download file" })}</DropdownMenuItem>}
                  {editable && <><DropdownMenuItem onSelect={() => onRename(selected.path)}>{t("playbooks.page.projects.workspace.rename", { defaultValue: "Rename" })}</DropdownMenuItem>{selected.symlinkTarget === undefined && <DropdownMenuCheckboxItem checked={selected.executable} onCheckedChange={(checked) => setDraft((current) => updateFile(current, selected.id, { executable: checked }))}>{t("playbooks.page.projects.workspace.executableFile", { defaultValue: "Executable file" })}</DropdownMenuCheckboxItem>}<DropdownMenuItem data-variant="destructive" onSelect={() => setDeletePath(selected.path)}>{t("delete")}</DropdownMenuItem></>}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {selected ? <div role="tabpanel" id={`file-panel-${selected.id}`} aria-labelledby={`file-tab-${selected.id}`} className="flex min-h-0 flex-1 flex-col">
            {issueMessage && <p role="alert" className="text-xs text-destructive">{issueMessage}</p>}
            {selected.symlinkTarget !== undefined ? <p>{t("playbooks.page.projects.workspace.symlink", { defaultValue: "Symbolic link" })}: {selected.symlinkTarget}</p> : selected.bytes ? <p>{t("playbooks.page.projects.workspace.binaryFile", { defaultValue: "Binary file ({{size}} bytes)", size: selected.bytes.length })}</p> : <div className="min-h-0 flex-1"><CodeEditor documentId={`${project.id}:${selected.id}`} fileName={selected.path} value={selected.content} readOnly={!editable} height="100%" minHeight="0" aria-label={t("playbooks.page.projects.files.content", { defaultValue: "Content" })} onChange={(value) => setDraft((current) => updateFile(current, selected.id, { content: value }))} /></div>}
          </div> : <EmptyState icon={FileCode2} title={draft.length ? t("playbooks.page.projects.workspace.noOpenFile", { defaultValue: "Select a file to open" }) : t("playbooks.page.projects.files.empty", { defaultValue: "No files yet." })} />}
        </div>
      </div>
      </>}
    </div>
  );
}

export default function ProjectFilesPage() {
  const { projectId: id = "" } = useParams();
  const { t } = useTranslation();
  const { can } = usePermissions();
  const location = useLocation();
  const returnHref = playbookReturnHref(new URLSearchParams(location.search).get(PLAYBOOK_RETURN_PARAM), PLAYBOOK_TAB_ROUTES.projects);
  const back = usePlaybookReturnBack(returnHref);

  const projectQuery = useQuery({
    queryKey: ["playbooks", "project", id],
    queryFn: () => getProject(id),
    enabled: id !== "" && can("READ", "PLAYBOOK_PROJECT"),
  });
  const revisionId = projectQuery.data?.current_revision_id;
  const filesQuery = useQuery({
    queryKey: FILES_QUERY_KEY(id, revisionId ?? ""),
    queryFn: () => getProjectRevision(id, revisionId!),
    enabled: !!id && !!revisionId && can("READ", "PLAYBOOK_PROJECT") && can("READ", "PLAYBOOK_PROJECT_REVISION"),
  });

  const sourceSection = location.pathname.endsWith("/source");
  const sourceReadFailed = sourceSection && (projectQuery.isError || filesQuery.isError);
  if (!id || !projectQuery.data || (!!revisionId && !filesQuery.data) || sourceReadFailed) {
    const pending = Boolean(id) && (projectQuery.fetchStatus === "fetching" || filesQuery.fetchStatus === "fetching");
    const failed = projectQuery.isError || filesQuery.isError;
    const missing = [projectQuery.error, filesQuery.error].some((error) => error instanceof ApiError && error.status === 404);
    return (
      <EntityEditorPage scope="routed"
        title={projectQuery.data?.name ?? t("playbooks.page.projects.files.title")}
        description={t("playbooks.page.projects.files.description")}
        breadcrumbs={[
          { key: "projects", label: t("playbooks.page.projects.title"), onClick: back },
          { key: "files", label: t("playbooks.page.projects.files.title") },
        ]}
        onBack={back} backLabel={t("back")} cancelLabel={t("cancel")}
      >
        {pending && !failed ? <output className="flex justify-center p-8">
          <Loader2 className="size-6 animate-spin" aria-label={t("loading")} />
        </output> : <div role="alert" className="flex flex-col items-start gap-4">
          <p>{t(failed && !missing ? "playbooks.page.projects.files.loadFailed" : "notFound.title")}</p>
          {failed && <Button variant="outline" onClick={() => { void projectQuery.refetch(); void filesQuery.refetch(); }}>{t("retry")}</Button>}
        </div>}
      </EntityEditorPage>
    );
  }

  return (
    <ProjectFilesEditor
      key={projectQuery.data.id}
      project={projectQuery.data}
      initialFiles={filesToDraft(filesQuery.data?.entries ?? [])}
      revision={filesQuery.data ?? null}
      returnHref={returnHref}
    />
  );
}
