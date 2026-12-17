import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert } from "lucide-react";
import PageChrome from "@/shared/ui-shared/PageChrome";
import type { CurrentUser } from "@/features/auth/api";
import {
  PermissionsContext,
  buildPermissions,
  usePermissions,
  type PermissionsValue,
} from "./permissionsContext";

export const PermissionsProvider = ({
  user,
  children,
}: {
  user: CurrentUser | undefined;
  children: React.ReactNode;
}) => {
  const value = useMemo(() => buildPermissions(user), [user]);
  return <PermissionsContext.Provider value={value}>{children}</PermissionsContext.Provider>;
};

/** Inline "you don't have access" panel for guarded routes. */
export const AccessDenied = ({ visible = true }: { visible?: boolean }) => {
  const { t } = useTranslation();
  const title = t("accessDenied.title");
  return (
    <>
      <PageChrome visible={visible} title={title} icon={ShieldAlert} />
      <div role="alert" className="space-y-1 px-4 py-4 text-sm">
        {!visible && <p className="font-medium">{title}</p>}
        <p className="max-w-prose text-muted-foreground">{t("accessDenied.body")}</p>
      </div>
    </>
  );
};

/**
 * Route/section guard. Renders children only when `check(permissions)` holds,
 * otherwise an {@link AccessDenied} panel (no redirect — avoids loops and keeps
 * the shell/nav in place).
 */
export const RequireCapability = ({
  check,
  children,
  visible = true,
}: {
  check: (permissions: PermissionsValue) => boolean;
  children: React.ReactNode;
  /** Retained off-route workspaces must not publish denial chrome. */
  visible?: boolean;
}) => {
  const permissions = usePermissions();
  return check(permissions) ? <>{children}</> : <AccessDenied visible={visible} />;
};
