import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import PageState from "@/shared/ui-shared/PageState";

/** Empty catalog and filtered list are different states; the reset keeps the search in place. */
export default function CatalogEmptyState({ filtered, emptyTitle, description, onReset }: Readonly<{
  filtered: boolean;
  emptyTitle: string;
  description?: string;
  onReset: () => void;
}>) {
  const { t } = useTranslation();
  if (!filtered) return <PageState kind="empty" title={emptyTitle} description={description} />;
  return <PageState kind="empty" title={t("noResults")} description={t("noResultsDescription")}
    action={<Button variant="outline" onClick={onReset}>{t("resetFilters")}</Button>} />;
}
