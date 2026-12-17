import { useLayoutEffect, useRef } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Hint } from "./Hint";

type Direction = -1 | 1;

export default function ReorderControls({ index, total, disabled, up, down, descriptionId, onMove }: {
  index: number;
  total: number;
  disabled?: boolean;
  up: string;
  down: string;
  descriptionId?: string;
  onMove: (direction: Direction) => void;
}) {
  const controls = useRef<HTMLSpanElement>(null);
  const pending = useRef<Direction | null>(null);
  useLayoutEffect(() => {
    if (disabled || !pending.current) return;
    // A pending write can remount the buttons. Keep focus on the same row, even at an edge.
    const pair = controls.current;
    const target = pair?.querySelector<HTMLButtonElement>(`button[data-move="${pending.current}"]:enabled`)
      ?? pair?.querySelector<HTMLButtonElement>("button:enabled");
    pending.current = null;
    if (!target || (document.activeElement !== document.body && !pair?.contains(document.activeElement))) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [index, disabled]);

  return <span ref={controls} className="inline-flex items-center gap-1">
    {([-1, 1] as const).map(direction => {
      const label = direction === -1 ? up : down;
      const Icon = direction === -1 ? ArrowUp : ArrowDown;
      return <Hint key={direction} content={label} tabStopWhenDisabled={false}>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={label} aria-describedby={descriptionId}
          data-move={direction} disabled={disabled || index + direction < 0 || index + direction >= total}
          onClick={event => {
            if (event.currentTarget === document.activeElement) pending.current = direction;
            onMove(direction);
          }}>
          <Icon aria-hidden="true" />
        </Button>
      </Hint>;
    })}
  </span>;
}
