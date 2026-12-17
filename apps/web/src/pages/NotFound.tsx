import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import StandalonePage from "@/shared/ui-shared/StandalonePage";
import { Button } from "@/shared/ui-primitives/button";
import { useBranding } from "@/app/BrandingContext";
import { useDocumentTitle } from "@/shared/hooks/useDocumentTitle";

const NotFound = () => {
  const { t } = useTranslation();
  const { appName } = useBranding();
  const title = t("notFound.title");
  useDocumentTitle([appName, title]);
  return (
    <StandalonePage data-testid="page-not-found" aria-labelledby="not-found-title">
      <h1 id="not-found-title" className="text-2xl font-semibold leading-8">{title}</h1>
      <p className="text-sm text-muted-foreground">{t("notFound.description")}</p>
      <Button asChild className="self-start">
        <Link to="/connections">{t("notFound.backToWorkspace")}</Link>
      </Button>
    </StandalonePage>
  );
};

export default NotFound;
