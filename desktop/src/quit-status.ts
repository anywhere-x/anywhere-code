import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

/** Ask only the backend spawned by this host. Unknown is never treated as idle. */
export function readWorkingCount(backend: ChildProcess | undefined): Promise<number | null> {
  if (!backend?.connected) return Promise.resolve(null);
  const requestId = randomUUID();
  return new Promise(resolve => {
    const unavailable = () => finish(null);
    const timer = setTimeout(unavailable, 3000);
    function finish(count: number | null) {
      clearTimeout(timer);
      backend!.off("message", reply).off("disconnect", unavailable).off("exit", unavailable);
      resolve(count);
    }
    function reply(raw: unknown) {
      if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "anywhere:quit-status-result"
        || !("requestId" in raw) || raw.requestId !== requestId) return;
      const n = "working" in raw ? raw.working : null;
      finish(typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);
    }
    backend.on("message", reply).once("disconnect", unavailable).once("exit", unavailable);
    try { backend.send({ type: "anywhere:quit-status", requestId }, error => { if (error) unavailable(); }); }
    catch { unavailable(); }
  });
}
