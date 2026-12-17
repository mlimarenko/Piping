import { useEffect } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { AlertCircle } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import PageState from "@/shared/ui-shared/PageState";
import StandalonePage from "@/shared/ui-shared/StandalonePage";
import { authErrorMessageFromCode } from "@/features/auth/errors";

const AuthRedirect = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { t } = useTranslation();
  const errorCode = searchParams.get("error");
  const error =
    authErrorMessageFromCode(t, errorCode) ??
    (errorCode ? t("auth.errors.ssoFailed") : null);

  useEffect(() => {
    if (errorCode) return undefined;
    const timer = setTimeout(() => {
      void navigate("/");
    }, 1500);
    return () => clearTimeout(timer);
  }, [errorCode, navigate]);

  if (error) {
    const loginSearch = errorCode ? `?${new URLSearchParams({ error: errorCode })}` : "";
    return (
      <StandalonePage aria-labelledby="auth-redirect-title">
        <h1 id="auth-redirect-title" className="flex items-start gap-2 text-2xl font-semibold leading-8">
          <AlertCircle className="mt-1.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
          {t("auth.signInFailed")}
        </h1>
        <p role="alert" className="text-sm text-muted-foreground">{error}</p>
        <Button asChild className="self-start">
          <Link to={`/auth/login${loginSearch}`}>{t("auth.backToLogin")}</Link>
        </Button>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <PageState kind="loading" title={t("auth.processing")} />
    </StandalonePage>
  );
};

export default AuthRedirect;
