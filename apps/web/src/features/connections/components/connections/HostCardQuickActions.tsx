import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { Textarea } from "@/shared/ui-primitives/textarea";
import { Contact, Ellipsis, Layers, MessageSquare, Network } from "lucide-react";
import { inventoryResourceDetailHref, inventoryResourceEditPath } from "@/features/inventory/resourceLinks";
import { appendHostComments } from "@/features/inventory/api";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/shared/ui-primitives/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui-primitives/popover";
import type { HostCardActionId } from "@/shared/settings/hostCardLayout";
import { useEntityDetail, type EntityContactsResult } from "./inspectorData";

type HostEntity = "Devices" | "Virtual Machines";

const buttonClass = "min-w-0 max-w-full whitespace-normal text-left [overflow-wrap:anywhere] pointer-coarse:min-h-11";
const focusId = (id: HostCardActionId) => `host-card-action-${id}`;

export default function HostCardQuickActions({ actions, entity, entityId, name, contacts, canRead, canUpdate, assignContact }: {
  actions: readonly HostCardActionId[];
  entity: HostEntity;
  entityId: string;
  name: string;
  contacts: EntityContactsResult;
  canRead: boolean;
  canUpdate: boolean;
  assignContact?: (returnTo: string) => string | undefined;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const restored = useRef("");
  const returnTo = (action: HostCardActionId) => `${location.pathname}${location.search}#${focusId(action)}`;
  const contactsTitle = t("connections.inspector.relations.contacts");
  const assignHref = assignContact?.(returnTo("contacts"));
  const contactHref = (id: string) => canUpdate ? inventoryResourceEditPath("Contacts", id, returnTo("contacts")) :
    inventoryResourceDetailHref("Contacts", id, returnTo("contacts"));
  const one = contacts.count === 1 && contacts.contacts.length === 1 ? contacts.contacts[0] : undefined;
  const oneHref = one?.contactId && contactHref(one.contactId);
  const slots: Partial<Record<HostCardActionId, ReactNode>> = {
    comment: canRead && <HostComment entity={entity} entityId={entityId} name={name} append={canUpdate ? (text) => appendHostComments(entity, entityId, text) : undefined} />,
    interfaces: canUpdate && (
      <Button asChild size="sm" variant="ghost" className={buttonClass}>
        <Link id={focusId("interfaces")} to={inventoryResourceEditPath(entity, entityId, returnTo("interfaces"), "interfaces")}><Network aria-hidden="true" />{t("connections.inspector.manageInterfaces")}</Link>
      </Button>
    ),
    "local-context": canUpdate && (
      <Button asChild size="sm" variant="ghost" className={buttonClass}>
        <Link id={focusId("local-context")} to={inventoryResourceEditPath(entity, entityId, returnTo("local-context"), "local-context")}><Layers aria-hidden="true" />{t("connections.inspector.editLocalContext")}</Link>
      </Button>
    ),
    contacts: (canRead || assignHref) && (
      !contacts.loading && !contacts.countLoading && !contacts.error && one && oneHref ? (
        <Button asChild size="sm" variant="ghost" className={buttonClass}>
          <Link id={focusId("contacts")} to={oneHref}><Contact aria-hidden="true" />{one.name}</Link>
        </Button>
      ) : assignHref && (!canRead || contacts.count === 0) ? (
        <Button asChild size="sm" variant="ghost" className={buttonClass}>
          <Link id={focusId("contacts")} aria-label={t("hostCardLayout.assignContactQuick")} to={assignHref}><Contact aria-hidden="true" />{t("connections.inspector.assignContact")}</Link>
        </Button>
      ) : <Popover>
        <PopoverTrigger asChild>
          <Button type="button" id={focusId("contacts")} size="sm" variant="ghost" className={buttonClass}><Contact aria-hidden="true" />{t("hostCardLayout.openContacts")}</Button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label={contactsTitle} className="max-w-[calc(100vw-1.5rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto">
          {contacts.loading || contacts.countLoading ? <p role="status">{t("loading")}</p> :
            contacts.error ? <p role="alert">{t("connections.inspector.relations.error")}</p> :
            contacts.contacts.length === 0 ? <p>{t("connections.inspector.relations.noContacts")}</p> :
            <ul className="grid gap-3">
              {contacts.contacts.map((contact) => {
                const href = contact.contactId ? contactHref(contact.contactId) : null;
                return <li key={contact.id} className="grid gap-1 [overflow-wrap:anywhere]">
                  {href ? <Link className="font-medium underline underline-offset-2" to={href}>{contact.name}</Link> : <span>{contact.name}</span>}
                  {contact.role && <span className="text-xs text-muted-foreground">{contact.role}</span>}
                  {canUpdate && <Link className="text-xs underline underline-offset-2" to={inventoryResourceEditPath("Contact Assignments", contact.id, returnTo("contacts"))}>{t("connections.inspector.editContactAssignment")}</Link>}
                </li>;
              })}
            </ul>}
          {assignHref && <Link className="mt-3 inline-block underline underline-offset-2" to={assignHref}>{t("connections.inspector.assignContact")}</Link>}
        </PopoverContent>
      </Popover>
    ),
  };
  const available = actions.filter((id) => Boolean(slots[id]));
  const overflow = available.slice(2);
  const overflowButton = useRef<HTMLButtonElement>(null);
  const contactsReady = !canRead || (!contacts.loading && !contacts.countLoading);
  useEffect(() => {
    const id = location.hash.slice(1);
    if (!id.startsWith("host-card-action-") || restored.current === location.key) return;
    if (id === focusId("contacts") && !contactsReady) return;
    const trigger = document.getElementById(id) ?? overflowButton.current;
    if (trigger) {
      trigger.focus();
      restored.current = location.key;
    }
  }, [contactsReady, location.hash, location.key]);
  if (available.length === 0) return null;
  return <ActionGroup role="group" aria-label={t("hostCardLayout.quickActions")} align="start" className="border-b border-border gap-1 px-3 py-1">
    {available.slice(0, 2).map((id) => <span className="inline-flex min-w-0 max-w-full" key={id}>{slots[id]}</span>)}
    {overflow.length > 0 && <Popover>
      <PopoverTrigger asChild>
        <Button ref={overflowButton} type="button" variant="ghost" size="sm" className={buttonClass}><Ellipsis aria-hidden="true" />{t("more")}</Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={t("hostCardLayout.quickActions")} className="grid gap-1 max-w-[calc(100vw-1.5rem)]">
        {overflow.map((id) => <span key={id} className="flex min-w-0">{slots[id]}</span>)}
      </PopoverContent>
    </Popover>}
  </ActionGroup>;
}

function HostComment({ entity, entityId, name, append }: {
  entity: HostEntity; entityId: string; name: string; append?: (addition: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const label = t("hostCardLayout.comment");
  return <Dialog open={open} onOpenChange={(next) => { if (!saving) setOpen(next); }}>
    <DialogTrigger asChild>
      <Button type="button" id={focusId("comment")} size="sm" variant="ghost" className={buttonClass}><MessageSquare aria-hidden="true" />{label}</Button>
    </DialogTrigger>
    <DialogContent description={name} closeDisabled={saving}>
      <DialogHeader><DialogTitle>{label}</DialogTitle><p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{name}</p></DialogHeader>
      {open && <HostCommentForm entity={entity} entityId={entityId} append={append} saving={saving} setSaving={setSaving} onSaved={() => setOpen(false)} />}
    </DialogContent>
  </Dialog>;
}

function HostCommentForm({ entity, entityId, append, saving, setSaving, onSaved }: {
  entity: HostEntity; entityId: string; append?: (addition: string) => Promise<void>;
  saving: boolean; setSaving: (saving: boolean) => void; onSaved: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);
  const comment = useEntityDetail(entity, entityId);
  const save = async () => {
    if (!append || !draft.trim() || saving || !comment.data || comment.isError) return;
    setSaving(true);
    setFailed(false);
    try {
      await append(draft.trim());
      await client.invalidateQueries({ queryKey: ["inspector", "entityDetail", entity, entityId] });
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  return <>
      {comment.isError ? <div role="alert" className="flex flex-wrap gap-2">
        <span>{t("hostCardLayout.commentLoadFailed")}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => void comment.refetch()}>{t("retry")}</Button>
      </div> : !comment.data ? <p role="status">{t("loading")}</p> :
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.data.resource.comments || t("hostCardLayout.noComment")}</p>}
      {append && <label className="grid gap-2 text-sm font-medium">
        {t("hostCardLayout.commentAddition")}
        <Textarea value={draft} onChange={(event) => setDraft(event.currentTarget.value)} disabled={saving} />
      </label>}
      {failed && <p role="alert" className="text-sm text-destructive">{t("hostCardLayout.commentSaveFailed")}</p>}
      <DialogFooter>
        <DialogClose asChild><Button type="button" variant="outline" disabled={saving}>{t(append ? "cancel" : "close")}</Button></DialogClose>
        {append && <Button type="button" disabled={saving || !draft.trim() || !comment.data || comment.isError} onClick={() => void save()}>{t("hostCardLayout.appendComment")}</Button>}
      </DialogFooter>
  </>;
}
