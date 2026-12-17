import { surfaceAccess } from "@/app/access";
import type { PermissionsValue } from "@/shared/auth/permissionsContext";
import type { ManagedLaunchInput, ManagedLaunchPreview } from "./api";
import type { SelectableSiteRunner, SiteRunnerSelection } from "@/shared/site-runners";

export function managedLaunchCapabilities({ can }: PermissionsValue) {
  const projectRead = can("READ", "PLAYBOOK_PROJECT") && can("READ", "PLAYBOOK_PROJECT_REVISION");
  const template = projectRead && can("READ", "PLAYBOOK_JOB_TEMPLATE")
    && can("EXECUTE", "PLAYBOOK_JOB_TEMPLATE") && can("EXECUTE_NATIVE", "PLAYBOOK_JOB_TEMPLATE");
  const managed = projectRead && can("READ", "PLAYBOOK_EXECUTION_ENVIRONMENT")
    && can("READ", "CONNECTION_TARGET") && can("CONNECT", "CONNECTION_TARGET")
    && can("DELEGATE_CREDENTIALS", "CONNECTION_TARGET");
  return {
    template,
    managedTemplate: managed && template && can("READ", "PLAYBOOK_TARGET_SET"),
    project: managed && can("EXECUTE_NATIVE", "PLAYBOOK_PROJECT"),
  };
}

export function canPrepareManagedPlaybook(permissions: PermissionsValue): boolean {
  const { project, template } = managedLaunchSources(permissions);
  return project || template;
}

export function managedLaunchSources(permissions: PermissionsValue) {
  const { project, managedTemplate } = managedLaunchCapabilities(permissions);
  return {
    project: project && surfaceAccess.playbookProjects(permissions) && surfaceAccess.playbookExecutionEnvironments(permissions),
    template: managedTemplate && surfaceAccess.playbookJobTemplates(permissions),
  };
}

/** Explicit recipient payload: generation is the selected authoritative value. */
export function outboundRunnerSelection(
  runner: SelectableSiteRunner | null,
): SiteRunnerSelection | null {
  return runner ? { runner_id: runner.runner_id, generation: runner.generation } : null;
}

export function matchesManagedLaunchPreview(
  launch: ManagedLaunchInput,
  preview: ManagedLaunchPreview,
  environmentId: string,
  paths: readonly string[],
): boolean {
  const targetIds = new Set(launch.target_ids);
  const resolvedIds = new Set(preview.targets.map(target => target.target_id));
  const selectedRunner = launch.outbound_runner;
  const recipientMatches = selectedRunner
    ? preview.outbound_recipient?.runner_id === selectedRunner.runner_id
      && preview.outbound_recipient?.generation === selectedRunner.generation
    : preview.outbound_recipient == null;
  return Boolean(preview.launch_digest)
    && launch.source.revision_id === preview.revision_id
    && environmentId === preview.execution_environment_id
    && paths.length === preview.playbook_paths.length
    && paths.every((path, index) => path === preview.playbook_paths[index])
    && targetIds.size === launch.target_ids.length
    && targetIds.size === preview.targets.length
    && resolvedIds.size === targetIds.size
    && [...targetIds].every(id => resolvedIds.has(id))
    && recipientMatches;
}
