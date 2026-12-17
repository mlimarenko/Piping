import { readCachedSettingValue, readRetiredLocalValue, retireLocalKey, writeCachedSettingValue } from "@/shared/settings/local-cache";
import { normalizeThemeSetting } from "@/shared/settings/registry";
import type { Theme } from "@/shared/hooks/theme-context";

const RETIRED_KEY = "piping-theme";
export const THEME_SETTING_KEY = "app.theme";
export const DEFAULT_THEME: Theme = "system";

export function getSystemTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function readCachedTheme(): Theme {
  return readCachedSettingValue(THEME_SETTING_KEY, normalizeThemeSetting)?.mode
    ?? readRetiredLocalValue(RETIRED_KEY, normalizeThemeSetting)?.mode
    ?? DEFAULT_THEME;
}

export function writeCachedTheme(mode: Theme): void {
  writeCachedSettingValue(THEME_SETTING_KEY, { mode });
  retireLocalKey(RETIRED_KEY);
}

export function applyThemeToDom(mode: "light" | "dark"): void {
  const classes = document.documentElement.classList;
  classes.toggle("dark", mode === "dark");
  classes.toggle("light", mode === "light");
}

export function applyCachedTheme(): void {
  const mode = readCachedTheme();
  applyThemeToDom(mode === "system" ? getSystemTheme() : mode);
}
