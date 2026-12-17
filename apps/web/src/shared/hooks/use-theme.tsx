import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSetting } from "@/shared/settings";
import { normalizeThemeSetting } from "@/shared/settings";
import {
  applyThemeToDom,
  DEFAULT_THEME,
  getSystemTheme,
  readCachedTheme,
  THEME_SETTING_KEY,
  writeCachedTheme,
} from "@/shared/theme/preference";

import { ThemeContext, type Theme } from "./theme-context";

interface ThemePreference {
  mode: Theme;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Fast-path: read from localStorage for instant first-paint (no flicker).
  const [localTheme, setLocalTheme] = useState<Theme>(readCachedTheme);
  const [systemTheme, setSystemTheme] = useState(getSystemTheme);

  // Detect authentication by checking the auth/me query cache.
  const authQuery = useQuery<unknown>({
    queryKey: ["auth", "me"],
    queryFn: () => undefined,
    enabled: false,
  });
  const isAuthenticated = authQuery.data !== undefined;

  const {
    value: themePref,
    setValue: setThemePref,
    isLoading,
  } = useSetting<ThemePreference>(
    THEME_SETTING_KEY,
    { mode: DEFAULT_THEME },
    {
      enabled: isAuthenticated,
      normalize: normalizeThemeSetting,
      bootstrapCache: true,
    },
  );

  // Active theme: once loaded from API use it; before hydration use localStorage.
  const activeTheme = (!isLoading && isAuthenticated) ? themePref.mode : localTheme;
  const resolvedTheme = activeTheme === "system" ? systemTheme : activeTheme;

  // Apply theme class to DOM and write localStorage cache on every change.
  useEffect(() => {
    applyThemeToDom(resolvedTheme);
    writeCachedTheme(activeTheme);
  }, [activeTheme, resolvedTheme]);

  // Keep the effective theme observable by controls as well as by CSS.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
      setSystemTheme(getSystemTheme());
    };
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const setTheme = (t: Theme) => {
    setLocalTheme(t);
    writeCachedTheme(t);
    if (isAuthenticated) {
      // The DOM and local cache already carry the choice; `setValue` never
      // rejects and restores the previous preference if the write fails, so the
      // theme stays applied locally without claiming the save succeeded.
      void setThemePref({ mode: t });
    }
  };

  return (
    <ThemeContext.Provider value={{ theme: activeTheme, resolvedTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}
