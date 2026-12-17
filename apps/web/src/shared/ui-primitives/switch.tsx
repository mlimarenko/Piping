import * as React from "react";
import * as SwitchPrimitives from "@radix-ui/react-switch";

import { cn } from "@/shared/lib/utils";
import { RequiredMark } from "./label";

const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      "peer inline-flex h-[24px] w-[44px] shrink-0 cursor-pointer items-center rounded-full border p-px motion-safe:transition-colors data-[state=checked]:bg-primary data-[state=checked]:border-primary data-[state=unchecked]:border-control-contrast data-[state=unchecked]:bg-control enabled:hover:border-foreground enabled:active:[&>span]:scale-85 disabled:cursor-not-allowed disabled:opacity-50",
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className="pointer-events-none block size-[20px] rounded-full bg-primary-foreground motion-safe:transition-transform data-[state=checked]:translate-x-[20px] data-[state=unchecked]:bg-control-contrast"
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export function SwitchRow({ label, description, required, "aria-describedby": describedBy, ...control }: {
  label: string;
  description?: React.ReactNode;
  required?: boolean;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = React.useId();
  const hint = description ? `${id}-hint` : undefined;
  return <label htmlFor={id} className="flex min-h-[44px] w-fit min-w-0 max-w-full cursor-pointer flex-col justify-center gap-1 py-[8px] [overflow-wrap:anywhere] has-disabled:cursor-not-allowed">
    <span className="flex min-w-0 items-center gap-[12px]">
      <span className="min-w-0 text-sm font-medium">{label}{required && <RequiredMark />}</span>
      <Switch id={id} aria-label={label} aria-required={required || undefined} aria-describedby={describedBy ?? hint} {...control} />
    </span>
    {description && <span id={hint} className="text-xs font-normal text-muted-foreground">{description}</span>}
  </label>;
}

export { Switch };
