import FormSelect, { type FormSelectOption } from "@/shared/ui-shared/FormSelect";

export default function FilterSelect({ label, value, onChange, options, emptyLabel, compact }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: FormSelectOption[];
  emptyLabel?: string;
  compact?: boolean;
}) {
  return <FormSelect
    label={compact ? undefined : label}
    aria-label={label}
    labelClassName="text-xs font-normal text-muted-foreground"
    className={compact ? "max-w-full basis-44 grow sm:max-w-48 sm:grow-0" : undefined}
    triggerClassName="gap-[4px] px-[8px]"
    options={emptyLabel ? [{ value: "", label: emptyLabel }, ...options] : options}
    value={value}
    onValueChange={onChange}
  />;
}
