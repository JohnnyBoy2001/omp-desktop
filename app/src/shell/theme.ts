/** Applies the theme preference to <html data-theme>; "system" follows Windows light/dark live. */
import { useEffect } from "react";
import { useSettings } from "../state";

export function useApplyTheme(): void {
  const pref = useSettings().theme;
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const theme = pref === "system" ? (media.matches ? "light" : "dark") : pref;
      document.documentElement.dataset.theme = theme;
    };
    apply();
    if (pref !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [pref]);
}
