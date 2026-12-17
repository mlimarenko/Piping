import { useState } from "react";
import type { PlaybookTab } from "@/features/playbooks/playbookTabs";
import { RunDetailPanel } from "@/features/playbooks/RunDetailPanel";
import type { ManagedLaunchCreatedHandler } from "./ManagedLaunchPreparation";

export interface PlaybookTabViewerProps {
  tab: PlaybookTab;
  onLaunchCreated?: ManagedLaunchCreatedHandler;
}

/**
 * Thin wrapper around `RunDetailPanel` for the Connections tab viewer switch.
 * No `onClose` — closing a playbook tab is handled by the tab
 * strip's own close button, not the panel header.
 */
function PlaybookTabResult({ tab, onLaunchCreated }: PlaybookTabViewerProps) {
  const [selectedRunId, selectRun] = useState<string | null>(null);
  return (
    <RunDetailPanel
      compact
      target={tab.target}
      selectedRunId={selectedRunId}
      onSelectRun={selectRun}
      playbookName={tab.playbookName}
      onLaunchCreated={onLaunchCreated}
      className="h-full"
    />
  );
}

function PlaybookTabViewer(props: PlaybookTabViewerProps) {
  return <PlaybookTabResult key={props.tab.id} {...props} />;
}

export default PlaybookTabViewer;
