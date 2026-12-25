import type { InjectionKey, Ref } from "vue";
import type { ActiveProcessItem } from "../../api";

/** Shared session process projection; consumers filter ownership without starting another poll. */
export const ACTIVE_SESSION_PROCESSES_KEY: InjectionKey<Readonly<Ref<ActiveProcessItem[]>>> =
  Symbol("active-session-processes");
