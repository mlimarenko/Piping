import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import DataflowEndpointPicker from "./DataflowEndpointPicker";
import { dataflowEndpointError } from "./dataflowEndpoints";
import type { DataflowEndpoint } from "./dataflows-api";

export const DATAFLOW_SIDE_LIMIT = 32;

function newEndpoint(): DataflowEndpoint {
  return { object_type: "dcim.device", object_id: null, address_mode: "default", ipaddresses: [] };
}

function newRowKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** One ordered side of a flow. The wire payload is the array itself; row keys
 * exist only to keep pickers stable while rows are added or removed. */
export default function DataflowEndpointListEditor({ label, rowLabel = label, addLabel, value, onChange, disabled = false, showErrors = false }: Readonly<{
  label: string;
  rowLabel?: string;
  addLabel: string;
  value: DataflowEndpoint[];
  onChange: (value: DataflowEndpoint[]) => void;
  disabled?: boolean;
  showErrors?: boolean;
}>) {
  const { t } = useTranslation();
  const [rowKeys, setRowKeys] = useState(() => value.map(newRowKey));
  const valueLength = value.length;
  const fallbackKeys = useMemo(() => Array.from({ length: valueLength }, newRowKey), [valueLength]);
  const keys = rowKeys.length === valueLength ? rowKeys : fallbackKeys;
  const countErrorId = useId();
  const countError = showErrors && (value.length === 0 || value.length > DATAFLOW_SIDE_LIMIT);
  const atLimit = value.length >= DATAFLOW_SIDE_LIMIT;
  const change = (index: number, endpoint: DataflowEndpoint) => {
    onChange(value.map((current, row) => row === index ? endpoint : current));
  };
  const remove = (index: number) => {
    setRowKeys(current => current.filter((_, row) => row !== index));
    onChange(value.filter((_, row) => row !== index));
  };
  const add = () => {
    setRowKeys(current => [...current, newRowKey()]);
    onChange([...value, newEndpoint()]);
  };
  return <fieldset aria-invalid={countError || undefined} aria-describedby={countError ? countErrorId : undefined}
    className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
    <legend className="text-sm font-medium">{label}</legend>
    {countError
      ? <p id={countErrorId} role="alert" className="text-xs text-status-negative">{t(value.length ? "dataflows.sideLimit" : "dataflows.endpointRequired")}</p>
      : <p className="text-xs text-muted-foreground">{t("dataflows.sideLimit")}</p>}
    <ul className="flex min-w-0 flex-col gap-3">
      {value.map((endpoint, index) => (
        <li key={keys[index] ?? index} className="min-w-0">
          <div className="@container/endpoint flex min-w-0 flex-wrap items-start gap-2">
            <div className="min-w-0 flex-[1_1_12rem]">
              <DataflowEndpointPicker label={`${rowLabel} ${index + 1}`} value={endpoint} onChange={next => change(index, next)}
                disabled={disabled} error={showErrors ? dataflowEndpointError(endpoint) : undefined} />
            </div>
            <Button type="button" variant="ghost" size="icon" className="ml-auto shrink-0 text-muted-foreground hover:text-destructive @[16rem]/endpoint:mt-7"
              aria-label={`${t("dataflows.removeEndpoint")} ${rowLabel} ${index + 1}`} disabled={disabled} onClick={() => remove(index)}>
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          </div>
        </li>
      ))}
    </ul>
    {!atLimit && <Button type="button" variant="outline" size="sm" className="self-start" onClick={add} disabled={disabled} aria-describedby={countError ? countErrorId : undefined}>
      <Plus aria-hidden="true" className="size-4" />{addLabel}
    </Button>}
  </fieldset>;
}
