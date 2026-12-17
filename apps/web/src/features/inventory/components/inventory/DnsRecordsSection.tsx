import { useId, useState } from "react";
import FormSelect from "@/shared/ui-shared/FormSelect";
import FormField from "@/shared/ui-shared/FormField";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, Plus, Trash2 } from "lucide-react";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Badge } from "@/shared/ui-primitives/badge";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import type { Resource } from "@/shared/api/types";
import {
  createDnsRecord,
  deleteDnsRecord,
  listDnsRecords,
  listDnsZones,
  validateDnsRecordDraft,
  type DnsRecordDraft,
  type DnsRecordType,
} from "../../dnsInventory";

interface DnsRecordsSectionProps {
  resource: Resource;
}

function initialIpValue(resource: Resource): string {
  const raw = resource.name ?? "";
  return raw.split("/")[0]?.trim() ?? "";
}

export default function DnsRecordsSection({
  resource,
}: Readonly<DnsRecordsSectionProps>) {
  const zoneFieldId = useId();
  const { can } = usePermissions();
  const queryClient = useQueryClient();
  const canEdit = can("UPDATE", "INVENTORY");

  const defaultIp = initialIpValue(resource);
  const defaultType: DnsRecordType = defaultIp.includes(":") ? "AAAA" : "A";

  const [creating, setCreating] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DnsRecordDraft>({
    zone_id: "",
    name: "",
    record_type: defaultType,
    value: defaultIp,
    ttl: "",
    description: "",
  });

  const queryKey = ["inventory-dns-records", resource.id];
  const recordsQuery = useQuery({
    queryKey,
    queryFn: () => listDnsRecords({ ip_address_id: resource.id }),
  });

  const zonesQuery = useQuery({
    queryKey: ["inventory-dns-zones"],
    queryFn: listDnsZones,
    enabled: creating,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey });

  const createMutation = useMutation({
    mutationFn: () =>
      createDnsRecord({
        zone_id: draft.zone_id.trim(),
        name: draft.name.trim(),
        record_type: draft.record_type,
        value: draft.value.trim(),
        ip_address_id: resource.id,
        ttl: draft.ttl.trim() ? Number(draft.ttl.trim()) : null,
        description: draft.description.trim(),
      }),
    onSuccess: async () => {
      setCreating(false);
      setValidationError(null);
      setDraft({
        zone_id: "",
        name: "",
        record_type: defaultType,
        value: defaultIp,
        ttl: "",
        description: "",
      });
      await invalidate();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteDnsRecord(id),
    onSuccess: async () => {
      await invalidate();
    },
  });

  const items = recordsQuery.data ?? [];
  const zones = zonesQuery.data ?? [];

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const err = validateDnsRecordDraft(draft);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    createMutation.mutate();
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
      aria-label="DNS Records"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-base font-semibold">DNS Records</h2>
          <Badge variant="secondary">{items.length}</Badge>
        </div>
        {canEdit && !creating && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setCreating(true);
              setValidationError(null);
            }}
          >
            <Plus className="size-3.5" />
            Add DNS record
          </Button>
        )}
      </div>

      {creating && (
        <form
          onSubmit={handleSubmit}
          className="grid grid-cols-1 gap-2.5 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-2"
          aria-label="DNS record editor"
        >
          <FormField label="DNS Zone" htmlFor={zoneFieldId}>
            <SearchableSelect
              id={zoneFieldId}
              aria-label="DNS Zone"
              aria-required="true"
              value={draft.zone_id}
              onValueChange={(value) =>
                setDraft((prev) => ({ ...prev, zone_id: value }))
              }
              placeholder="Select zone..."
              items={[{ id: "", label: "Select zone..." }, ...zones.map((zone) => ({ id: zone.id, label: zone.name }))]}
            />
          </FormField>
            <FormSelect
              label="Record Type"
              aria-label="DNS record type"
              value={draft.record_type}
              onValueChange={(value) =>
                setDraft((prev) => ({
                  ...prev,
                  record_type: value as DnsRecordType,
                }))
              }
              options={[
                { value: "A", label: "A (IPv4)" },
                { value: "AAAA", label: "AAAA (IPv6)" },
                { value: "CNAME", label: "CNAME" },
                { value: "PTR", label: "PTR" },
              ]}
            />
          <label className="flex flex-col gap-1 text-xs font-medium">
            <span>Owner Name</span>
            <Input
              value={draft.name}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, name: event.target.value }))
              }
              placeholder="e.g. www or @"
              required
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            <span>Value</span>
            <Input
              value={draft.value}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, value: event.target.value }))
              }
              placeholder="IP address or target hostname"
              required
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            <span>TTL (seconds, optional)</span>
            <Input
              value={draft.ttl}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, ttl: event.target.value }))
              }
              placeholder="60..86400"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            <span>Description</span>
            <Input
              value={draft.description}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  description: event.target.value,
                }))
              }
              placeholder="Optional note"
            />
          </label>
          {(validationError || createMutation.isError) && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:col-span-2"
            >
              {validationError ?? "Failed to create DNS record."}
            </div>
          )}
          <div className="flex justify-end gap-2 sm:col-span-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setCreating(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={createMutation.isPending}
            >
              Create record
            </Button>
          </div>
        </form>
      )}

      {recordsQuery.isPending && (
        <p className="text-xs text-muted-foreground">Loading DNS records...</p>
      )}
      {recordsQuery.isError && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          Failed to load DNS records.
        </div>
      )}
      {!recordsQuery.isPending &&
        !recordsQuery.isError &&
        items.length === 0 && (
          <p className="text-xs text-muted-foreground">
            No DNS records linked to this IP address.
          </p>
        )}

      {items.length > 0 && (
        <ul className="flex flex-col gap-2">
          {items.map((rec) => (
            <li
              key={rec.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2.5 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{rec.record_type}</Badge>
                <span className="font-mono text-xs font-medium">{rec.fqdn}</span>
                <span className="text-xs text-muted-foreground">{"->"}</span>
                <span className="font-mono text-xs">{rec.value}</span>
                {rec.ttl != null && (
                  <Badge variant="secondary">TTL {rec.ttl}s</Badge>
                )}
              </div>
              {canEdit && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Delete ${rec.fqdn}`}
                  disabled={deleteMutation.isPending}
                  onClick={() => deleteMutation.mutate(rec.id)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
