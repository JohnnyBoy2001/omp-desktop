/**
 * Pure state machine and option builder for the SessionMenu "Swap profile" flyout submenu.
 * Hovering opens the submenu temporarily (leaving closes it after a short grace period); clicking pins it open so
 * moving the pointer away keeps it visible until the user chooses a profile, clicks outside, or presses Esc.
 */

export type SubmenuMode = "closed" | "hover" | "pinned";

export type SubmenuAction =
  | "triggerEnter"
  | "triggerClick"
  | "triggerKeyboardOpen"
  | "submenuEnter"
  | "leaveExpired"
  | "otherItemEnter"
  | "dismiss";

export function nextSubmenuMode(mode: SubmenuMode, action: SubmenuAction): SubmenuMode {
  switch (action) {
    case "triggerEnter":
      return mode === "pinned" ? "pinned" : "hover";
    case "triggerClick":
      return mode === "pinned" ? "closed" : "pinned";
    case "triggerKeyboardOpen":
      return "pinned";
    case "submenuEnter":
      return mode;
    case "leaveExpired":
    case "otherItemEnter":
      return mode === "hover" ? "closed" : mode;
    case "dismiss":
      return "closed";
  }
}

export type ProfileOption = {
  profile: string;
  current: boolean;
};

/**
 * Merges discovered profiles, live-session profiles, and the current session's profile into a stable list
 * ("default" first when present, then remaining profiles sorted case-insensitively).
 */
export function buildProfileOptions(
  listed: readonly string[],
  liveProfiles: readonly string[],
  currentProfile: string,
): ProfileOption[] {
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (trimmed) seen.add(trimmed);
  };
  for (const p of listed) add(p);
  for (const p of liveProfiles) add(p);
  add(currentProfile || "default");

  const sorted = [...seen].sort((a, b) => {
    if (a === "default" && b !== "default") return -1;
    if (b === "default" && a !== "default") return 1;
    return a.localeCompare(b, undefined, { sensitivity: "base" });
  });
  const active = currentProfile.trim() || "default";
  return sorted.map((profile) => ({ profile, current: profile === active }));
}
