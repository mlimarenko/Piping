import { type MouseEvent, useCallback } from "react";
import { BookText, GitBranch } from "lucide-react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";

import { isPipingDesktopShell, openExternalUrl } from "@/app/desktop/runtime";
import { IS_DEMO } from "@/demo/env";
import { BUILD_VERSION_LABEL } from "@/shared/lib/build-version";

const linkClass = "inline-flex min-h-[24px] items-center gap-1 whitespace-nowrap rounded-sm px-1 hover:text-foreground pointer-coarse:min-h-[44px]";

const StatusBar = () => {
  const { t } = useTranslation();
  const handleExternalLinkClick = useCallback((
    url: string,
    event: MouseEvent<HTMLAnchorElement>,
  ) => {
    if (!isPipingDesktopShell()) return;
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    void openExternalUrl(url).catch((error) => {
      console.error("Failed to open external URL in Piping Desktop.", error);
    });
  }, []);

  return (
    <footer className="flex min-h-7 shrink-0 flex-wrap items-center justify-center gap-x-1.5 border-t border-border/30 bg-muted/30 px-3 text-xs text-muted-foreground sm:gap-x-2">
      <a
        href="https://piping.space"
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => handleExternalLinkClick("https://piping.space", event)}
        className={linkClass}
      >
        {t("footer.copyright", { year: new Date().getFullYear() })}
      </a>
      <span className="max-w-full [overflow-wrap:anywhere]">{IS_DEMO ? t("footer.demo") : BUILD_VERSION_LABEL}</span>
      <a
        href="https://github.com/mlimarenko/piping"
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => handleExternalLinkClick("https://github.com/mlimarenko/piping", event)}
        className={linkClass}
      >
        <GitBranch className="h-3 w-3" aria-hidden="true" />
        <span>{t("footer.github")}</span>
      </a>
      <Link
        to="/api-docs"
        className={linkClass}
      >
        <BookText className="h-3 w-3" aria-hidden="true" />
        <span>{t("footer.apiDocs")}</span>
      </Link>
    </footer>
  );
};

export default StatusBar;
