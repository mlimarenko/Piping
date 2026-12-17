import { useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { useApiMutation } from "@/shared/api/hooks";
import StandalonePage from "@/shared/ui-shared/StandalonePage";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { INPUT_ACTION, INPUT_ACTION_SPACE } from "@/shared/ui-primitives/controlSize";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import { AlertCircle, Eye, EyeOff } from "lucide-react";
import { useBranding } from "@/app/BrandingContext";
import PipingLogo from "@/shared/ui-shared/PipingLogo";
import { useDocumentTitle } from "@/shared/hooks/useDocumentTitle";
import { buildSsoStartUrl, getAuthProviders, login, safeLoginReturnTo } from "@/features/auth/api";
import {
  authErrorMessageFromApiError,
  authErrorMessageFromCode,
} from "@/features/auth/errors";
import type { ApiError } from "@/shared/api/client";

const AuthLogin = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnTo = safeLoginReturnTo(searchParams.get("redirect_to"));
  const { t } = useTranslation();
  const { appName } = useBranding();
  useDocumentTitle([appName]);
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberDevice, setRememberDevice] = useState(false);
  const identifierInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const [formError, setFormError] = useState<{ message: string; field?: "identifier" | "password" } | null>(null);
  const [dismissedQueryErrorCode, setDismissedQueryErrorCode] = useState<
    string | null
  >(null);
  const queryErrorCode = searchParams.get("error");
  const queryError =
    authErrorMessageFromCode(t, queryErrorCode) ??
    (queryErrorCode ? t("auth.errors.ssoFailed") : "");
  const queryErrorDismissed =
    queryErrorCode !== null && dismissedQueryErrorCode === queryErrorCode;
  const error = (formError?.field ? "" : formError?.message) || (queryErrorDismissed ? "" : queryError);
  const dismissQueryError = () => setDismissedQueryErrorCode(queryErrorCode);

  const providers = useQuery({
    queryKey: ["auth", "providers"],
    queryFn: getAuthProviders,
    retry: false,
  });

  const loginMutation = useApiMutation({
    mutationFn: login,
    onSuccess: () => navigate(returnTo, { replace: true }),
    onError: (err: ApiError) => {
      dismissQueryError();
      setFormError({ message: authErrorMessageFromApiError(t, err) ?? t("auth.signInFailed") });
    },
  });

  const handleIdentifierChange = (value: string) => {
    if (loginMutation.isPending) return;
    setIdentifier(value);
    setFormError(null);
    dismissQueryError();
  };

  const handlePasswordChange = (value: string) => {
    if (loginMutation.isPending) return;
    setPassword(value);
    setFormError(null);
    dismissQueryError();
  };

  const handleLogin = (e: React.FormEvent) => {
    e.preventDefault();
    if (loginMutation.isPending) return;
    if (!identifier.trim()) {
      dismissQueryError();
      setFormError({ message: t("auth.identifierRequired"), field: "identifier" });
      identifierInput.current?.focus();
      return;
    }
    if (!password) {
      dismissQueryError();
      setFormError({ message: t("auth.passwordRequired"), field: "password" });
      passwordInput.current?.focus();
      return;
    }
    loginMutation.mutate({ identifier: identifier.trim(), password, rememberDevice });
  };

  const handleSso = () => {
    if (loginMutation.isPending) return;
    setFormError(null);
    dismissQueryError();
    window.location.href = buildSsoStartUrl(returnTo, rememberDevice);
  };

  const loading = loginMutation.isPending;
  const localEnabled = providers.data?.localEnabled ?? true;
  const oidcEnabled = providers.data?.oidcEnabled ?? false;
  const rememberTtl = providers.data?.rememberDeviceTtlSeconds ?? 0;
  const rememberControl = rememberTtl > 0 ? (
    <Checkbox
      className="h-auto min-h-9 w-fit max-w-full justify-start gap-2 px-1 text-start text-sm text-foreground max-md:min-h-11 pointer-coarse:min-h-11"
      checked={rememberDevice}
      onCheckedChange={(checked) => setRememberDevice(checked === true)}
      disabled={loading}
    >
      {t("auth.rememberDevice")}
    </Checkbox>
  ) : null;

  return (
    <StandalonePage aria-labelledby="login-title">
      <div className="flex min-w-0 items-center gap-3">
        <PipingLogo size={28} className="shrink-0" />
        <h1 id="login-title" className="min-w-0 text-2xl font-semibold leading-8 text-foreground [overflow-wrap:anywhere]">{appName}</h1>
      </div>
      {error && (
        <div id="login-error" role="alert" className="flex items-start gap-2 rounded-md border border-destructive/25 bg-destructive/10 p-3 text-sm text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {error}
        </div>
      )}
      {localEnabled && (
        <form onSubmit={handleLogin} className="flex flex-col gap-4" aria-busy={loading}>
          <FormField htmlFor="login-identifier" label={t("auth.identifier")}
            error={formError?.field === "identifier" ? formError.message : undefined}>
            <FormFieldControl>
              <Input
                id="login-identifier"
                ref={identifierInput}
                disabled={loading}
                value={identifier}
                onChange={(e) => handleIdentifierChange(e.target.value)}
                placeholder={t("auth.identifierPlaceholder")}
                aria-required="true"
                aria-describedby={error ? "login-error" : undefined}
                autoComplete="username"
              />
            </FormFieldControl>
          </FormField>
          <FormField htmlFor="login-password" label={t("auth.password")}
            error={formError?.field === "password" ? formError.message : undefined}>
            <div className="relative">
              <FormFieldControl>
                <Input
                  id="login-password"
                  ref={passwordInput}
                  disabled={loading}
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => handlePasswordChange(e.target.value)}
                  placeholder={t("auth.passwordPlaceholder")}
                  className={INPUT_ACTION_SPACE}
                  aria-required="true"
                  aria-describedby={error ? "login-error" : undefined}
                  autoComplete="current-password"
                />
              </FormFieldControl>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                disabled={loading}
                onClick={() => setShowPassword((v) => !v)}
                aria-label={t(showPassword ? "auth.hidePassword" : "auth.showPassword")}
                aria-pressed={showPassword}
                className={INPUT_ACTION}
              >
                {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </Button>
            </div>
          </FormField>
          {rememberControl}
          <Button type="submit" className="h-auto min-h-9 w-full whitespace-normal py-2" loading={loading}>
            {t("auth.signIn")}
          </Button>
        </form>
      )}
      {!localEnabled && oidcEnabled && rememberControl}
      {oidcEnabled && (
        <div className={localEnabled ? "border-t border-border pt-4" : undefined}>
          <Button
            variant={localEnabled ? "outline" : "default"}
            className="h-auto min-h-9 w-full whitespace-normal py-2"
            onClick={handleSso}
            disabled={loading}
          >
            {t("auth.continueWithSso")}
          </Button>
        </div>
      )}
    </StandalonePage>
  );
};

export default AuthLogin;
