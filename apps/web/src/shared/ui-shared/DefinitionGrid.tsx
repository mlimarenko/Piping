import type { ReactNode } from "react";
import { cn } from "@/shared/lib/utils";

/** A read-only definition-list grid: one label/value pair per field. */
export interface DefinitionGridField {
  label: string;
  value: ReactNode;
  emphasis?: boolean;
}

interface DefinitionGridProps {
  fields: DefinitionGridField[];
  singleColumn?: boolean;
}

const DefinitionGrid = ({ fields, singleColumn }: DefinitionGridProps) => (
  <dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4", !singleColumn && "sm:grid-cols-2 lg:grid-cols-3")}>
    {fields.map((field) => (
      <div key={field.label} className="min-w-0">
        <dt className="text-xs leading-5 text-muted-foreground">{field.label}</dt>
        <dd className={cn("text-sm leading-5 text-foreground [overflow-wrap:anywhere]", field.emphasis && "font-semibold")}>
          {field.value == null || field.value === "" || field.value === false ? "—" : field.value}
        </dd>
      </div>
    ))}
  </dl>
);

export default DefinitionGrid;
