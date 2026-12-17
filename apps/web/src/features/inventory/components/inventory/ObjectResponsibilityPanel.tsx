import { useState } from "react";
import FormSelect from "@/shared/ui-shared/FormSelect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronDown, Trash2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Badge } from "@/shared/ui-primitives/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";
import { usePermissions } from "@/shared/auth/permissionsContext";
import EntityPicker from "@/shared/forms/EntityPicker";
import { inventoryResourceOptions, inventoryResourceOptionsQuery } from "../../resourceOptions";
import { addObjectContact, deleteObjectContact, getObjectResponsibility, setObjectOwner, type ContactPriority } from "../../objectResponsibility";

interface ObjectResponsibilityPanelProps {
  objectType: string;
  objectId: string;
}

export default function ObjectResponsibilityPanel({ objectType, objectId }: Readonly<ObjectResponsibilityPanelProps>) {
  const { t } = useTranslation();
  const { can, scopeKey } = usePermissions();
  const canRead = can("READ", "INVENTORY", "entry");
  const canEdit = canRead && can("UPDATE", "INVENTORY", "entry");
  const canAssignContact = canEdit && can("CREATE", "INVENTORY");
  const canRemoveContact = canEdit && can("DELETE", "INVENTORY");
  const queryClient = useQueryClient();
  const [ownerOpen, setOwnerOpen] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);
  const [editingOwner, setEditingOwner] = useState(false);
  const [ownerId, setOwnerId] = useState("");
  const [addingContact, setAddingContact] = useState(false);
  const [contactId, setContactId] = useState("");
  const [roleId, setRoleId] = useState("");
  const [priority, setPriority] = useState<ContactPriority>("primary");
  const queryKey = ["inspector", "responsibility", objectType, objectId, scopeKey];
  const respQuery = useQuery({ queryKey, queryFn: () => getObjectResponsibility(objectType, objectId), enabled: canRead });
  const ownersQuery = useQuery({ ...inventoryResourceOptionsQuery("Owners"), enabled: canEdit && ownerOpen && editingOwner });
  const contactsQuery = useQuery({ ...inventoryResourceOptionsQuery("Contacts"), enabled: canAssignContact && contactsOpen && addingContact });
  const rolesQuery = useQuery({ ...inventoryResourceOptionsQuery("Contact Roles"), enabled: canAssignContact && contactsOpen && addingContact });
  const refreshInspector = () => queryClient.invalidateQueries({ queryKey: ["inspector"] });
  const refreshContacts = () => Promise.all([
    refreshInspector(),
    queryClient.invalidateQueries({ queryKey: ["inventory", "resources", "Contact Assignments"] }),
  ]);
  const ownerMutation = useMutation({
    mutationFn: (id: string | null) => setObjectOwner({ object_type: objectType, object_id: objectId, owner_id: id }),
    onSuccess: async () => { setEditingOwner(false); await refreshInspector(); },
  });
  const addMutation = useMutation({
    mutationFn: () => addObjectContact({ object_type: objectType, object_id: objectId, contact_id: contactId, role_id: roleId, priority }),
    onSuccess: async () => {
      setAddingContact(false); setContactId(""); setRoleId(""); setPriority("primary");
      await refreshContacts();
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteObjectContact(id),
    onSuccess: refreshContacts,
  });
  const data = respQuery.data;
  const contacts = data?.contacts ?? [];
  const sectionClass = "flex min-h-10 w-full items-center gap-2 text-left text-sm font-medium hover:text-primary focus-visible:outline-2 focus-visible:outline-ring";
  const optionError = (retry: () => void) => (
    <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
      {t("inventory.responsibility.optionsError")}
      <Button type="button" size="sm" variant="ghost" onClick={retry}>{t("retry")}</Button>
    </div>
  );

  if (!canRead) return null;
  if (respQuery.isPending) return <p role="status" className="text-sm text-muted-foreground">{t("inventory.responsibility.loading")}</p>;
  if (respQuery.isError || !data) return (
    <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
      {t("inventory.responsibility.loadError")}
      <Button type="button" size="sm" variant="ghost" onClick={() => void respQuery.refetch()}>{t("retry")}</Button>
    </div>
  );

  return (
    <section aria-label={t("inventory.responsibility.title")} className="divide-y divide-border border-y border-border">
      {data.supports_owner && <Collapsible open={ownerOpen} onOpenChange={setOwnerOpen}>
        <CollapsibleTrigger className={sectionClass}>
          <ChevronDown aria-hidden="true" className={`size-4 transition-transform ${ownerOpen ? "rotate-180" : ""}`} />
          {t("inventory.responsibility.owner")}
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pb-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {data.owner ? <><span>{data.owner.name}</span>{data.owner.group_name && <Badge variant="outline">{data.owner.group_name}</Badge>}</>
              : <span className="text-muted-foreground">{t("inventory.responsibility.noOwner")}</span>}
          </div>
          {canEdit && !editingOwner && <Button type="button" size="sm" variant="ghost" onClick={() => {
            setOwnerId(data.owner?.id ?? ""); ownerMutation.reset(); setEditingOwner(true);
          }}>{t("inventory.responsibility.changeOwner")}</Button>}
          {canEdit && editingOwner && <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault(); if (ownerId) ownerMutation.mutate(ownerId);
          }}>
            {ownersQuery.isError ? optionError(() => void ownersQuery.refetch()) : <EntityPicker
              entity="Owners" label={t("inventory.responsibility.owner")} value={ownerId} onChange={setOwnerId}
              options={inventoryResourceOptions("Owners", ownersQuery.data?.items ?? [])} loading={ownersQuery.isLoading}
            />}
            {ownerMutation.isError && <p role="alert" className="text-sm text-destructive">{t("inventory.responsibility.saveError")}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={!ownerId || ownerMutation.isPending || ownersQuery.isError}>{t("save")}</Button>
              {data.owner && <Button type="button" size="sm" variant="outline" disabled={ownerMutation.isPending} onClick={() => ownerMutation.mutate(null)}>{t("inventory.responsibility.clearOwner")}</Button>}
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditingOwner(false)}>{t("cancel")}</Button>
            </div>
          </form>}
        </CollapsibleContent>
      </Collapsible>}
      <Collapsible open={contactsOpen} onOpenChange={setContactsOpen}>
        <CollapsibleTrigger className={sectionClass}>
          <ChevronDown aria-hidden="true" className={`size-4 transition-transform ${contactsOpen ? "rotate-180" : ""}`} />
          {t("inventory.responsibility.contacts")} <Badge variant="secondary">{contacts.length}</Badge>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pb-3">
          {contacts.length === 0 ? <p className="text-sm text-muted-foreground">{t("inventory.responsibility.noContacts")}</p> :
            <ul className="space-y-2">{contacts.map((contact) => <li key={contact.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span>{contact.contact_name}</span>
                {contact.role_name && <Badge variant="outline">{contact.role_name}</Badge>}
                {contact.priority && <Badge variant="secondary">{t(`inventory.responsibility.priority.${contact.priority}`)}</Badge>}
                {contact.contact_email && <span className="text-muted-foreground">{contact.contact_email}</span>}
              </div>
              {canRemoveContact && <Button type="button" size="sm" variant="ghost" aria-label={t("inventory.responsibility.removeContact", { name: contact.contact_name })}
                disabled={deleteMutation.isPending} onClick={() => deleteMutation.mutate(contact.id)}><Trash2 aria-hidden="true" className="size-4" /></Button>}
            </li>)}</ul>}
          {deleteMutation.isError && <p role="alert" className="text-sm text-destructive">{t("inventory.responsibility.removeError")}</p>}
          {canAssignContact && !addingContact && <Button type="button" size="sm" variant="ghost" onClick={() => { addMutation.reset(); setAddingContact(true); }}>{t("inventory.responsibility.assignContact")}</Button>}
          {canAssignContact && addingContact && <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (contactId && roleId) addMutation.mutate(); }}>
            {contactsQuery.isError ? optionError(() => void contactsQuery.refetch()) : <EntityPicker
              entity="Contacts" label={t("inventory.responsibility.contact")} value={contactId} onChange={setContactId}
              options={inventoryResourceOptions("Contacts", contactsQuery.data?.items ?? [])} loading={contactsQuery.isLoading}
            />}
            {rolesQuery.isError ? optionError(() => void rolesQuery.refetch()) : <EntityPicker
              entity="Contact Roles" label={t("inventory.resources.fields.contactRole")} value={roleId} onChange={setRoleId}
              options={inventoryResourceOptions("Contact Roles", rolesQuery.data?.items ?? [])} loading={rolesQuery.isLoading}
            />}
            <FormSelect
              label={t("inventory.responsibility.priorityLabel")}
              value={priority}
              onValueChange={setPriority}
              options={(["primary", "secondary", "tertiary", "inactive"] as const).map((value) => ({
                value, label: t(`inventory.responsibility.priority.${value}`),
              }))}
            />
            {addMutation.isError && <p role="alert" className="text-sm text-destructive">{t("inventory.responsibility.saveError")}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={!contactId || !roleId || addMutation.isPending || contactsQuery.isError || rolesQuery.isError}>{t("inventory.responsibility.assignContact")}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAddingContact(false)}>{t("cancel")}</Button>
            </div>
          </form>}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
