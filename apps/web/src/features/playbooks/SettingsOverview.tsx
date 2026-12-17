import { ChevronRight } from "lucide-react";
import { Link } from "react-router";

type SettingsOverviewProps = {
  title: string;
  items: readonly { to: string; title: string; description: string }[];
};

export function SettingsOverview({ title, items }: SettingsOverviewProps) {
  if (!items.length) return null;
  return <section aria-label={title} className="min-w-0 divide-y divide-border rounded-lg bg-card">
    {items.map(item => (
      <Link key={item.to} to={item.to} aria-label={item.title}
        className="group flex items-center justify-between gap-3 px-[12px] py-[12px] text-sm first:rounded-t-lg last:rounded-b-lg hover:bg-surface-2 active:bg-accent md:px-[16px]">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h2 className="font-semibold group-hover:underline">{item.title}</h2>
          <p className="mt-1 text-muted-foreground">{item.description}</p>
        </div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
    ))}
  </section>;
}
