import { useEffect, useRef, useState } from "react";

/** Split panes share the space left by the sidebar, not the viewport. */
export function useWorkspaceWidth() {
  const workspace = useRef<HTMLDivElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState<number | null>(null);
  useEffect(() => {
    const element = workspace.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWorkspaceWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { workspace, workspaceWidth };
}
