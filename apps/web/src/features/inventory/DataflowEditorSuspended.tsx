import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import PageState from "@/shared/ui-shared/PageState";
import type { useDataflowEditorAccess } from "./useDataflowEditorForm";

/** Leave the draft owner mounted, but withdraw the record and all submit controls. */
export default function DataflowEditorSuspended({ access, dirty, title, retry }: Readonly<{
  access: ReturnType<typeof useDataflowEditorAccess>;
  dirty: boolean;
  title: string;
  retry?: () => void;
}>) {
  const { t } = useTranslation();
  return <EntityEditorPage scope="routed" {...access.navigation} title={title}
    dirty={dirty} dirtyMessage={t("editor.unsavedChanges")} cancelLabel={t("cancel")}>
    <PageState kind="error" title={access.accessError ?? t(access.readable ? "dataTable.errorTitle" : "dataflows.resolutionUnavailable")}
      action={access.readable && retry && <Button variant="outline" onClick={retry}>{t("retry")}</Button>} />
  </EntityEditorPage>;
}
