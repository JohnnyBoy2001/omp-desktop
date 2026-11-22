/**
 * Applies the appearance settings to <html>: the theme preference to `data-theme` ("system" follows Windows light/dark
 * live), the chat palette to `data-chat-palette` (collab-ui/transcript/palettes.css scopes it), the text size to the
 * root font size (rem-based styles scale with it), spacing to `--tr-space`, and `data-font` / `data-bold`.
 */
import { useEffect } from "react";
import { useSettings } from "../state";
import type { Spacing } from "../state";

/** Block-gap multiplier per spacing preference (T3 Code's gaps at 1). */
const SPACE_FACTOR: Record<Spacing, string> = { compact: "0.7", comfortable: "1", relaxed: "1.45" };

export function useApplyTheme(): void {
  const { theme: pref, chatPalette, textSize, spacing, font, boldColors } = useSettings();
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
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.chatPalette = chatPalette;
    root.dataset.font = font;
    root.dataset.bold = boldColors;
    root.style.fontSize = `${textSize}px`;
    root.style.setProperty("--tr-space", SPACE_FACTOR[spacing]);
  }, [chatPalette, font, boldColors, textSize, spacing]);
}
