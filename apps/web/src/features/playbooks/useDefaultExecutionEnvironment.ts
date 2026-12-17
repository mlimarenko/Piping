import { useQuery } from "@tanstack/react-query";

import { usePermissions } from "@/shared/auth/permissionsContext";
import { getDefaultExecutionEnvironment } from "./api";

/**
 * Single owner of the installation default execution environment query.
 *
 * The endpoint applies the caller's addressed environment Read and answers 404
 * for an absent, disabled or unreadable default, so a failure is surfaced as
 * absence by the consumer rather than replaced with the first listed row.
 */
export function useDefaultExecutionEnvironment(enabled: boolean) {
  const { scopeKey } = usePermissions();
  return useQuery({
    queryKey: ["playbooks", "default-execution-environment", scopeKey],
    queryFn: ({ signal }) => getDefaultExecutionEnvironment(signal),
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}
