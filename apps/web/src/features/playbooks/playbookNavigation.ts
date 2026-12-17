import { surfaceAccess } from "@/app/access";
import type { CapabilityCheck, PermissionsValue } from "@/shared/auth/permissionsContext";

export type PlaybooksTab =
  | "catalog"
  | "projects"
  | "job-templates"
  | "settings"
  | "execution-environments"
  | "target-sets"
  | "assignments"
  | "schedules"
  | "runs";

export const PLAYBOOK_TAB_ROUTES: Record<PlaybooksTab, string> = {
  catalog: "/playbooks/catalog",
  projects: "/playbooks/projects",
  "job-templates": "/playbooks/jobs",
  settings: "/playbooks/settings",
  "execution-environments": "/playbooks/settings/execution-environments",
  "target-sets": "/playbooks/settings/target-sets",
  assignments: "/playbooks/settings/assignments",
  schedules: "/playbooks/schedules",
  runs: "/playbooks/runs",
};

const PLAYBOOK_SETTINGS_TABS = [
  "projects",
  "job-templates",
  "execution-environments",
  "target-sets",
  "assignments",
] as const;
type PlaybookSettingsTab = (typeof PLAYBOOK_SETTINGS_TABS)[number];

/** The Settings tab and its surfaces form one settings section in the top row. */
export function isPlaybookSettingsTab(
  tab: PlaybooksTab,
): tab is PlaybookSettingsTab | "settings" {
  return (
    tab === "settings" ||
    (PLAYBOOK_SETTINGS_TABS as readonly PlaybooksTab[]).includes(tab)
  );
}

export interface PlaybookTabDefinition {
  tab: PlaybooksTab;
  /** Canonical route: the tab is selected by the path, not a query parameter. */
  route: string;
  labelKey: string;
  /** Fixed-surface entry gate; the setup pill, the tab strip and search share it. */
  gate: CapabilityCheck;
}

const PLAYBOOK_SURFACE_TABS: readonly Omit<PlaybookTabDefinition, "route">[] = [
  { tab: "catalog", labelKey: "playbooks.catalog.tab", gate: surfaceAccess.playbookCatalog },
  { tab: "projects", labelKey: "navItems.projects", gate: surfaceAccess.playbookProjects },
  { tab: "job-templates", labelKey: "navItems.jobTemplates", gate: surfaceAccess.playbookJobTemplates },
  { tab: "execution-environments", labelKey: "navItems.executionEnvironments", gate: surfaceAccess.playbookExecutionEnvironments },
  { tab: "target-sets", labelKey: "navItems.targetSets", gate: surfaceAccess.playbookTargetSets },
  { tab: "assignments", labelKey: "playbooks.page.assignments.title", gate: surfaceAccess.playbookAssignments },
  { tab: "schedules", labelKey: "navItems.schedules", gate: surfaceAccess.playbookSchedules },
  { tab: "runs", labelKey: "playbooks.page.runs.tab", gate: surfaceAccess.playbookRuns },
];

export const playbookSettingsTabGate: CapabilityCheck = permissions =>
  PLAYBOOK_SURFACE_TABS.some(({ tab, gate }) => isPlaybookSettingsTab(tab) && gate(permissions));

/** Every tab of the Playbooks shell, with its route, label key and entry gate. */
export const PLAYBOOK_TABS: readonly PlaybookTabDefinition[] = [
  ...PLAYBOOK_SURFACE_TABS.map((definition) => ({
    ...definition,
    route: PLAYBOOK_TAB_ROUTES[definition.tab],
  })),
  { tab: "settings", route: PLAYBOOK_TAB_ROUTES.settings, labelKey: "playbooks.page.settings", gate: playbookSettingsTabGate },
];

/**
 * Tabs the caller may open. The tab strip renders this list and the search
 * metadata projects it, so a tab never appears in one place and not the other.
 */
export function visiblePlaybookTabs(permissions: PermissionsValue): PlaybookTabDefinition[] {
  return PLAYBOOK_TABS.filter((definition) => definition.gate(permissions));
}

export function playbooksTabFromPath(
  pathname: string,
  fallback: PlaybooksTab = "catalog",
): PlaybooksTab {
  for (const [tab, path] of Object.entries(PLAYBOOK_TAB_ROUTES) as Array<
    [PlaybooksTab, string]
  >) {
    if (pathname === path) return tab;
  }
  return fallback;
}

export const PLAYBOOK_RUN_GROUP_PARAM = "group";
/** Row-selection parameter for one run inside the already-loaded group. */
export const PLAYBOOK_RUN_PARAM = "run";
export const PLAYBOOK_RUN_TEMPLATE_PARAM = "template";
export const PLAYBOOK_RUN_SCHEDULE_PARAM = "schedule";

export function playbookCatalogJobHref(job: Readonly<{ id: string; name: string }>): string {
  const params = new URLSearchParams({ source: "own", search: job.name, item: job.id });
  return `${PLAYBOOK_TAB_ROUTES.catalog}?${params}`;
}

export function playbookJobRunHistoryHref(templateId: string) {
  const params = new URLSearchParams({ [PLAYBOOK_RUN_TEMPLATE_PARAM]: templateId });
  return `${PLAYBOOK_TAB_ROUTES.runs}?${params}`;
}

export function playbookScheduleRunHistoryHref(scheduleId: string) {
  const params = new URLSearchParams({ [PLAYBOOK_RUN_SCHEDULE_PARAM]: scheduleId });
  return `${PLAYBOOK_TAB_ROUTES.runs}?${params}`;
}

/**
 * The Runs tab opens one target's result after checking group membership and
 * addressed Run Read. The group and run IDs stay together in the deep link.
 */
export function playbookRunGroupHref(groupId: string, runId?: string): string {
  const params = new URLSearchParams({ [PLAYBOOK_RUN_GROUP_PARAM]: groupId });
  if (runId) params.set(PLAYBOOK_RUN_PARAM, runId);
  return `${PLAYBOOK_TAB_ROUTES.runs}?${params.toString()}`;
}

/**
 * Sole builder/parser for the target-set preview deep link:
 *
 *   /playbooks/settings/target-sets?targetSet=<id>
 *
 * The launch dialog links here so the operator can review the full resolved
 * composition the run will use.
 */
export const PLAYBOOK_TARGET_SET_PARAM = "targetSet";

export function playbookTargetSetPreviewHref(targetSetId: string): string {
  const params = new URLSearchParams({ [PLAYBOOK_TARGET_SET_PARAM]: targetSetId });
  return `${PLAYBOOK_TAB_ROUTES["target-sets"]}?${params.toString()}`;
}
