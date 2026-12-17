import { useState } from "react";
import { Button } from "@/shared/ui-primitives/button";
import { SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/shared/ui-primitives/dialog";
import { Hint } from "@/shared/ui-shared/Hint";
import HostCardLayoutEditor from "@/shared/ui-shared/HostCardLayoutEditor";
import type { UseSettingResult } from "@/shared/settings/hooks";
import type { HostCardFieldDefinition, HostCardKind, HostCardLayout } from "@/shared/settings/hostCardLayout";

export default function HostCardLayoutDialog({ kind, fields, open, onOpenChange, preference }: {
  kind: HostCardKind;
  fields: readonly HostCardFieldDefinition[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preference: UseSettingResult<HostCardLayout>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<HostCardLayout>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const canEdit = preference.isConfirmed && !preference.isError && !pending;
  const title = t("hostCardLayout.configure");
  const close = (next: boolean) => {
    if (pending) return;
    setDraft(undefined);
    setFailed(false);
    onOpenChange(next);
  };
  const commit = async (reset: boolean) => {
    if (!canEdit || (!reset && !draft)) return;
    setPending(true);
    setFailed(false);
    const saved = reset ? await preference.resetValue() : await preference.setValue(draft!);
    setPending(false);
    if (!saved) setFailed(true);
    else {
      setDraft(undefined);
      onOpenChange(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <Hint content={title}>
        <DialogTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground pointer-coarse:size-11" aria-label={title}>
            <SlidersHorizontal aria-hidden="true" />
          </Button>
        </DialogTrigger>
      </Hint>
      <DialogContent description={t("hostCardLayout.description")} closeDisabled={pending} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <p className="text-sm text-muted-foreground">{t(`hostCardLayout.${kind}`)} · {t(preference.hasUserOverride ? "hostCardLayout.personal" : "hostCardLayout.inherits")}</p>
        </DialogHeader>
        {preference.isError ? <p role="alert">{t("hostCardLayout.settingsLoadFailed")}</p> : !preference.isConfirmed ? <p role="status">{t("loading")}</p> :
          <HostCardLayoutEditor value={draft ?? preference.value} fields={fields} disabled={!canEdit} onChange={setDraft} />}
        {failed && <p role="alert" className="text-sm text-destructive">{t("hostCardLayout.settingsSaveFailed")}</p>}
        <DialogFooter>
          {preference.hasUserOverride && <Button type="button" variant="outline" disabled={!canEdit} onClick={() => void commit(true)}>{t("hostCardLayout.resetPersonal")}</Button>}
          <DialogClose asChild><Button type="button" variant="ghost" disabled={pending}>{t("cancel")}</Button></DialogClose>
          <Button type="button" disabled={!canEdit || !draft} onClick={() => void commit(false)}>{t("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
