import { useRef } from "react";
import { Button } from "@/shared/ui-primitives/button";
import { HelpCircle } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui-primitives/popover";
import { Hint } from "./Hint";

export function FieldHelp({ text, href }: { text?: string; href?: string }) {
  const returning = useRef(false);
  if (!text) return null;

  const icon = <HelpCircle className="size-3.5" aria-hidden="true" />;
  const action = (
    <Button asChild={!!href} type={href ? undefined : "button"} variant="ghost" size="icon-sm"
      aria-label={text} className="shrink-0 text-muted-foreground hover:text-foreground"
      onFocus={event => {
        // Returning from the expanded explanation must not reopen its tooltip.
        if (returning.current) event.preventDefault();
        returning.current = false;
      }}>
      {href ? <a href={href} target="_blank" rel="noopener noreferrer">{icon}</a> : icon}
    </Button>
  );
  if (href) return <Hint content={text}>{action}</Hint>;

  return (
    <Popover>
      <Hint content={text}>
        <PopoverTrigger asChild>{action}</PopoverTrigger>
      </Hint>
      <PopoverContent aria-label={text} collisionPadding={8} onEscapeKeyDown={() => { returning.current = true; }}
        className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-16px)] overflow-y-auto text-sm [overflow-wrap:anywhere]">
        {text}
      </PopoverContent>
    </Popover>
  );
}
