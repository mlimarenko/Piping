import { useId } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

const InspectorSection = ({ title, icon: Icon, sectionKey, expanded, onToggle, children }: {
  title: React.ReactNode;
  icon: React.ElementType;
  sectionKey: string;
  expanded: string[];
  onToggle: (k: string) => void;
  children: React.ReactNode;
}) => {
  const isExpanded = expanded.includes(sectionKey);
  const bodyId = useId();
  return (
    <div className="border-b border-border last:border-b-0">
      <button type="button" onClick={() => onToggle(sectionKey)} aria-expanded={isExpanded} aria-controls={bodyId}
        className="flex min-h-10 w-full items-start gap-2 px-3 py-2.5 text-sm font-medium leading-5 text-foreground hover:bg-accent/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11">
        <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-left [overflow-wrap:anywhere]">{title}</span>
        {isExpanded ? <ChevronDown aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />}
      </button>
      <div id={bodyId} hidden={!isExpanded} className="space-y-1 px-3 pb-3">{isExpanded && children}</div>
    </div>
  );
};

export default InspectorSection;
