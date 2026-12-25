// Vite's production preload runtime dispatches the original rejected error before
// handing it to a library's catch. Identity, not error text, identifies that phase.
const moduleFailures = new WeakSet<object>();

if (typeof window !== "undefined"
  && typeof window.addEventListener === "function"
  && typeof window.removeEventListener === "function") {
  window.addEventListener("vite:preloadError", (event) => {
    const error = (event as Event & { payload?: unknown }).payload;
    if ((typeof error === "object" && error !== null) || typeof error === "function") moduleFailures.add(error);
    // Do not preventDefault: the original error must continue to its real owner.
  });
}

export function isModuleLoadFailure(error: unknown): boolean {
  return ((typeof error === "object" && error !== null) || typeof error === "function") && moduleFailures.has(error);
}
