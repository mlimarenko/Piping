import { queryOptions } from "@tanstack/react-query";
import { usePermissions, type PermissionsValue } from "@/shared/auth/permissionsContext";
import type { ConnectionTarget } from "@/shared/api/types";
import { useSetting } from "@/shared/settings/hooks";
import { DEFAULT_HOST_PLAYBOOK_ACTIONS, HOST_PLAYBOOK_ACTIONS_SETTING } from "@/shared/settings/registry";
import { getTargetPlaybookAssignments, type PlaybookTargetAssignment } from "./api";

export type PrepareHostPlaybook = (host: ConnectionTarget, item: PlaybookTargetAssignment, getOpener: () => HTMLElement | null) => void;

export function canPrepareHostPlaybooks(can: PermissionsValue["can"]) {
  return can("EXECUTE", "PLAYBOOK_JOB_TEMPLATE") && can("EXECUTE_NATIVE", "PLAYBOOK_JOB_TEMPLATE");
}

export function useHostPlaybookActionsVisible(enabled: boolean, placement: "card" | "inspector") {
  const { can } = usePermissions();
  const available = enabled && canPrepareHostPlaybooks(can);
  const isCard = placement === "card";
  const setting = useSetting(HOST_PLAYBOOK_ACTIONS_SETTING, DEFAULT_HOST_PLAYBOOK_ACTIONS, { enabled: available && isCard, staleTime: 0 });
  return available && (!isCard || (setting.isConfirmed && !setting.isFetching && !setting.isError && setting.value === "show"));
}

export function targetPlaybookActionsQuery(targetId: string, scopeKey: string) {
  return queryOptions({
    queryKey: ["playbooks", "target-assignments", targetId, scopeKey] as const,
    queryFn: ({ signal }) => getTargetPlaybookAssignments(targetId, undefined, signal),
    retry: false,
  });
}

export function isRunnableHostPlaybookAssignment({ assignment, job_template }: PlaybookTargetAssignment) {
  return assignment.enabled && assignment.visible && assignment.executable
    && job_template.enabled && job_template.inventory.kind === "managed";
}
