import { useQuery } from "@tanstack/react-query";

import { usePermissions } from "@/shared/auth/permissionsContext";
import { listRecords, type ConnConfRecord } from "@/features/connections/connection-config/api";

export type ProjectAuthOptionGap = "forbidden" | "error" | null;

export type ProjectAuthOptions = {
  sshRecords: ConnConfRecord[];
  sshRecordsLoading: boolean;
  sshRecordsGap: ProjectAuthOptionGap;
};

/** Named SSH records selectable as project Git credentials and native inventory access. */
export function useProjectAuthOptions(enabled = true): ProjectAuthOptions {
  const { can } = usePermissions();
  const canReadRecords = can("READ", "CONFIG_CONTEXT");
  const records = useQuery({
    queryKey: ["connection-config", "records", "project-auth"],
    queryFn: () => listRecords({ protocol: "ssh", enabled: "true" }),
    enabled: enabled && canReadRecords,
  });
  return {
    sshRecords: records.data ?? [],
    sshRecordsLoading: records.isLoading,
    sshRecordsGap: !canReadRecords ? "forbidden" : records.isError ? "error" : null,
  };
}
