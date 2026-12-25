import { shallowRef } from "vue";
import type { EngineConnectionDTO } from "../../../contracts/engine-connections";
import { appStorage } from "../utils/appStorage";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";

type Connection = Pick<EngineConnectionDTO, "owner_user_id" | "connection_id" | "kind">;

// Tuned for icon contrast on both light and dark card and sidebar surfaces.
const automaticPalette = [
  { id: "blue", color: "#4279d5" },
  { id: "teal", color: "#188981" },
  { id: "green", color: "#5b872e" },
  { id: "amber", color: "#aa711e" },
  { id: "rose", color: "#bd5d86" },
  { id: "violet", color: "#9068c5" },
] as const;

// Adding manual options keeps existing automatic assignments stable.
export const engineIconPalette = [
  ...automaticPalette,
  { id: "red", color: "#c8585c" },
] as const;

export type EngineColorPreference = "auto" | (typeof engineIconPalette)[number]["id"];

// Cache only the current account's loaded preferences.
const preferences = shallowRef(new Map<string, EngineColorPreference | undefined>());
let stopObserving: (() => void) | undefined;
onUserScopeReset(() => {
  stopObserving?.();
  stopObserving = undefined;
  preferences.value = new Map();
});

function keyForCurrentOwner(connection: Connection): string | undefined {
  if (!connection.owner_user_id || !connection.connection_id || connection.owner_user_id !== userScopeOwner()) return;
  return `anywhere.engine-icon-color.v1:${JSON.stringify([connection.owner_user_id, connection.connection_id])}`;
}

function paletteOption(preference: unknown) {
  return engineIconPalette.find((option) => option.id === preference);
}

function readPreference(key: string): EngineColorPreference | undefined {
  try {
    return paletteOption(appStorage.getItem(key))?.id ?? "auto";
  } catch {
    return undefined;
  }
}

function refreshLoadedPreferences(key?: string): void {
  const cache = preferences.value;
  if (key !== undefined && !cache.has(key)) return;
  let updated: typeof cache | undefined;
  for (const loadedKey of key === undefined ? cache.keys() : [key]) {
    const latest = readPreference(loadedKey);
    // A failed refresh keeps the last confirmed value and can recover on the next refresh.
    if (latest === undefined || latest === cache.get(loadedKey)) continue;
    (updated ??= new Map(cache)).set(loadedKey, latest);
  }
  if (updated && preferences.value === cache) preferences.value = updated;
}

function observePreferences(): void {
  if (stopObserving || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const target = window;
  // Desktop canonical storage has no change event. Reread when the window regains focus.
  const onFocus = () => refreshLoadedPreferences();
  function onStorage(event: StorageEvent) {
    if (target.anywhereDesktop) return;
    try {
      if (event.storageArea !== target.localStorage) return;
    } catch {
      return;
    }
    // Reread the key rather than using a possibly outdated event value. A clear has no key.
    refreshLoadedPreferences(event.key ?? undefined);
  }
  target.addEventListener("focus", onFocus);
  target.addEventListener("storage", onStorage);
  stopObserving = () => {
    target.removeEventListener?.("focus", onFocus);
    target.removeEventListener?.("storage", onStorage);
  };
}

/** Undefined means the preference is unreadable or the connection is outside the active account. */
export function engineColorPreference(connection: Connection): EngineColorPreference | undefined {
  const cache = preferences.value;
  const key = keyForCurrentOwner(connection);
  if (!key) return;
  observePreferences();
  if (!cache.has(key)) cache.set(key, readPreference(key));
  return cache.get(key);
}

export function setEngineColorPreference(connection: Connection, preference: EngineColorPreference): boolean {
  const key = keyForCurrentOwner(connection);
  if (!key || (preference !== "auto" && !paletteOption(preference))) return false;
  const scope = userScopeVersion();
  // The local cache may be stale. Every explicit choice, including Auto, requires a durable receipt.
  if (appStorage.setItemDurable(key, preference).status !== "persisted" || scope !== userScopeVersion()) return false;
  observePreferences();
  const cache = preferences.value;
  if (cache.get(key) !== preference) preferences.value = new Map(cache).set(key, preference);
  return true;
}

function automaticColor(connection: Connection): string {
  if (connection.kind === "builtin_local") return "var(--color-text-secondary, #61666b)";
  let hash = 0x811c9dc5;
  for (let index = 0; index < connection.connection_id.length; index++) {
    hash = Math.imul(hash ^ connection.connection_id.charCodeAt(index), 0x01000193);
  }
  const bucket = (hash ^ (hash >>> 16)) >>> 0;
  return automaticPalette[bucket % automaticPalette.length].color;
}

/** Safe reactive color for an engine icon belonging to the active account. */
export function engineIconColor(connection?: Connection | null): string | undefined {
  if (!connection) return;
  // Track scope resets even while the connection is outside the active account.
  const preference = engineColorPreference(connection);
  if (connection.owner_user_id !== userScopeOwner()) return;
  return paletteOption(preference)?.color ?? automaticColor(connection);
}
