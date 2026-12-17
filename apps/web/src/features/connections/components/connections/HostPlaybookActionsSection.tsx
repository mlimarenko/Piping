import { useQuery } from "@tanstack/react-query";
import { ClipboardList } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PlaybookTargetAssignment } from "@/features/playbooks/api";
import {
  isRunnableHostPlaybookAssignment,
  targetPlaybookActionsQuery,
  useHostPlaybookActionsVisible,
} from "@/features/playbooks/hostPlaybookActions";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import InspectorSection from "./InspectorSection";

interface ActionProps {
  targetId: string;
  onLaunch: (item: PlaybookTargetAssignment, opener: HTMLElement) => void;
}

function HostPlaybookActionButtons({ targetId, onLaunch }: ActionProps) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const query = useQuery({ ...targetPlaybookActionsQuery(targetId, scopeKey), staleTime: 0 });
  if (query.isPending || query.isFetching) return <p role="status" className="text-xs text-muted-foreground">{t("loading")}</p>;
  if (query.isError) return <div className="flex flex-wrap items-center gap-2">
    <p role="alert" className="text-xs text-muted-foreground">{t("playbooks.inspector.loadFailed")}</p>
    <Button size="sm" variant="outline" onClick={() => void query.refetch()}>{t("retry")}</Button>
  </div>;
  const actions = query.data.items.filter(isRunnableHostPlaybookAssignment);
  if (actions.length === 0) return <p className="text-xs text-muted-foreground">{t("playbooks.inspector.empty")}</p>;
  return <div className="flex flex-wrap gap-1">{actions.map(item => (
    <Button key={item.assignment.id} size="sm" variant="outline" onClick={event => onLaunch(item, event.currentTarget)} className="h-auto min-h-8 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]">
      {item.assignment.name || item.job_template.name}
    </Button>
  ))}</div>;
}

export default function HostPlaybookActionsSection({ targetId, onLaunch, expanded, onToggle, placement }: ActionProps & {
  expanded: string[];
  onToggle: (key: string) => void;
  placement: "card" | "inspector";
}) {
  const { t } = useTranslation();
  const visible = useHostPlaybookActionsVisible(true, placement);
  if (!visible) return null;
  return (
    <InspectorSection title={t("playbooks.inspector.title")} icon={ClipboardList} sectionKey="playbooks" expanded={expanded} onToggle={onToggle}>
      <HostPlaybookActionButtons targetId={targetId} onLaunch={onLaunch} />
    </InspectorSection>
  );
}
