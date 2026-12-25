/**
 * Second-level "now" heartbeat.
 *
 * Relative time copy ("running 3 minutes", "5 minutes ago", "12s elapsed") is computed once at render
 * time and is not recomputed as long as the data does not change — a running row would freeze at the
 * first frame's reading. This composable provides a `now` that advances once per second; consumers
 * pass it as the explicit time source to the time copy functions. When `enabled` is false the clock
 * stops (no busy work while the panel is invisible or no entry is running).
 *
 * It uses ``serverNow()`` rather than ``Date.now()``: the same source as server timestamps, so clock
 * drift cannot turn "elapsed" into a negative or absurd value.
 */
import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import { serverNow } from "../utils/serverClock";

export function useNowTick(enabled: () => boolean, intervalMs = 1000): Ref<number> {
  const now = ref(serverNow());
  // window.setInterval: returns a DOM number (not Node's Timeout).
  let timer: number | null = null;

  function stop(): void {
    if (timer === null) return;
    window.clearInterval(timer);
    timer = null;
  }

  function sync(): void {
    if (!enabled()) {
      stop();
      return;
    }
    // Align once on resume/startup, so readings do not drift by the gap accumulated while stopped.
    now.value = serverNow();
    if (timer === null) {
      timer = window.setInterval(() => {
        now.value = serverNow();
      }, intervalMs);
    }
  }

  watch(enabled, sync, { immediate: true });
  onBeforeUnmount(stop);

  return now;
}
