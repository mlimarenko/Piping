import { Suspense, useCallback, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import AppSidebar from "./AppSidebar";
import TopBar from "./TopBar";
import StatusBar from "./StatusBar";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { me } from "@/features/auth/api";
import { PermissionsProvider } from "@/shared/auth/permissions";
import { AlertCircle } from "lucide-react";
import { ApiError } from "@/shared/api/client";
import { Button } from "@/shared/ui-primitives/button";
import { useLanguagePreference } from "@/shared/i18n/useLanguagePreference";
import { useApplyUiScale, useUiScalePreference } from "@/shared/hooks/useUiScalePreference";
import { useDocumentTitle } from "@/shared/hooks/useDocumentTitle";
import { ErrorBoundary } from "@/shared/ui-shared/ErrorBoundary";
import { useBranding } from "@/app/BrandingContext";
import { sectionLabelKeyForPath } from "./routeTitle";
import { AssistantProvider, AssistantWindow } from "@/features/assistant";
import { Sheet, SheetContent, SheetTitle } from "@/shared/ui-primitives/sheet";
import ConnectionsWorkspaceOutlet from "@/features/connections/ConnectionsWorkspaceOutlet";
import { PageChromeProvider } from "@/shared/ui-shared/pageChromeContext";
import PageLayout from "@/shared/ui-shared/PageLayout";
import PageState, { PageRenderError } from "@/shared/ui-shared/PageState";
import StandalonePage from "@/shared/ui-shared/StandalonePage";
import TelemetryConsentBanner from "./TelemetryConsentBanner";

function LanguagePreferenceSync({ userId }: { userId: string }) {
  useLanguagePreference(userId);
  return null;
}

const AppShell = () => {
  const location = useLocation();
  const { t } = useTranslation();
  const { appName } = useBranding();

  // `<instance> · <active section>`, using the same localized nav labels the
  // sidebar shows. Routes outside the shell nav fall back to the bare instance
  // name. This (with the detached-session effect) is the sole writer of
  // `document.title`; branding no longer sets it directly.
  const sectionKey = sectionLabelKeyForPath(location.pathname, location.search);
  useDocumentTitle([appName, sectionKey ? t(sectionKey) : null]);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => !collapsed);
  }, []);
  const isMobile = useIsMobile();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const authQuery = useQuery({
    queryKey: ["auth", "me"],
    queryFn: me,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const uiScalePreference = useUiScalePreference(Boolean(authQuery.data));
  useApplyUiScale(uiScalePreference.value);

  if (authQuery.isPending) {
    return (
      <StandalonePage><PageState kind="loading" /></StandalonePage>
    );
  }

  if (!authQuery.data) {
    if (authQuery.isError && !(authQuery.error instanceof ApiError && authQuery.error.status === 401)) {
      return (
        <StandalonePage aria-labelledby="app-startup-error">
          <div role="alert">
            <h1 id="app-startup-error" className="flex items-start gap-2 text-2xl font-semibold leading-8">
              <AlertCircle className="mt-1.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
              {t("dataTable.errorTitle")}
            </h1>
          </div>
          <Button className="self-start" onClick={() => { void authQuery.refetch(); }} loading={authQuery.isFetching}>{t("retry")}</Button>
        </StandalonePage>
      );
    }
    // Confirmed unauthenticated state is redirected by SessionRecovery.
    return null;
  }

  return (
    <PermissionsProvider user={authQuery.data}>
      <LanguagePreferenceSync key={authQuery.data.id} userId={authQuery.data.id} />
      <AssistantProvider>
        <PageChromeProvider navigationToken={location.key}>
        <div className="relative h-[var(--app-vh)] w-full overflow-hidden">
          <a href="#main-content" className="sr-only z-[100] rounded-md bg-primary p-3 text-primary-foreground focus:not-sr-only focus:absolute focus:left-4 focus:top-4"
            onClick={(event) => { event.preventDefault(); document.getElementById("main-content")?.focus(); }}>
            {t("topBar.skipToContent")}
          </a>
          <div className="relative z-10 flex h-[var(--app-vh)] w-full overflow-hidden">
            {!isMobile && (
              <AppSidebar collapsed={sidebarCollapsed} onToggle={toggleSidebar} />
            )}

            {isMobile && (
              <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
                <SheetContent side="left" hideClose className="w-fit max-w-full p-0" aria-describedby={undefined}
                  onCloseAutoFocus={() => document.getElementById("mobile-navigation-toggle")?.focus()}>
                  <SheetTitle className="sr-only">{t("nav.mainNavigation")}</SheetTitle>
                  <AppSidebar collapsed={false} onToggle={() => setMobileSidebarOpen(false)} onNavigate={() => setMobileSidebarOpen(false)} />
                </SheetContent>
              </Sheet>
            )}

            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
              <TopBar
                onToggleMobileSidebar={() => setMobileSidebarOpen(!mobileSidebarOpen)}
                showMobileToggle={isMobile}
                mobileSidebarOpen={mobileSidebarOpen}
              />
              <main id="main-content" tabIndex={-1} className="relative min-h-[min(60%,384px)] min-w-0 flex-1 overflow-y-auto overflow-x-hidden has-[[data-slot=section-link-badge]]:[scrollbar-gutter:stable] outline-none">
                <ConnectionsWorkspaceOutlet />
                {/*
                  The page gets its own boundary INSIDE the shell. The only
                  boundary used to sit above <Routes>, so a render error in one
                  screen replaced the whole application — sidebar, top bar and
                  status bar included — leaving no way to navigate anywhere
                  else. Scoped here, a crashed page keeps the frame around it,
                  and the route key clears a caught error before the next
                  page registers chrome, without replacing the shell/workspace.
                */}
                <ErrorBoundary key={location.pathname} scope="Page" boundary="page" fallback={({ reset }) => <PageRenderError reset={reset} />}>
                   <Suspense fallback={<PageLayout><PageState kind="loading" /></PageLayout>}>
                    <Outlet />
                  </Suspense>
                </ErrorBoundary>
              </main>
              <StatusBar />
            </div>
          </div>
          <AssistantWindow />
          <TelemetryConsentBanner />
        </div>
        </PageChromeProvider>
      </AssistantProvider>
    </PermissionsProvider>
  );
};

export default AppShell;
