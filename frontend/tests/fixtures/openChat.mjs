import { fulfillSessionCatalog, isSessionCatalogRequest } from "./sessionCatalog.mjs";
import { createEngineConnectionFixture } from "./engineContext.mjs";
import { installObservationFixture, observationOpening } from "./sessionObservation.mjs";

export async function openChat(page, origin, sessions, opening) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const connection = createEngineConnectionFixture("fixture-current-account");
  const bindSession = session => ({ ...session, binding_state: "bound", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: session.id });
  // The observation stream is a never-ending empty snapshot; every other business route is answered below.
  if (opening) await installObservationFixture(page, [opening]);
  else await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (new URL(String(input), location.href).pathname !== "/api/sessions/updates/subscribe") return fetch(input, init);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: live_snapshot\ndata: ${JSON.stringify({ items: [] })}\n\n`));
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? null : request.postDataJSON();
    const json = value => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    const user = { userId: "fixture-current-account", username: "fixture-current-account", displayName: "acct" };
    if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user });
    if (url.pathname === "/api/engine-connections") return json({ connections: [connection] });
    if (url.pathname === "/api/sessions/status") return json({ items: [], server_time: new Date().toISOString() });
    if (request.method() === "GET" && url.pathname === "/api/permission/ai-review-model") return json({ model_id: null, available: [] });
    if (request.method() === "GET" && url.pathname === "/api/models/session-title-model") return json({ model_id: null, available: [] });
    if (url.pathname === "/api/permission/presets") return json({ presets: [] });
    if (url.pathname === "/api/devices") return json({ items: [], default_device_id: null });
    if (url.pathname === "/api/devices/status") return json({ devices: [], engine_reachable: true });
    if (url.pathname === "/api/settings") return json({});
    if (url.pathname === "/api/models/model-policy") return json([]);
    if (url.pathname === "/api/sessions/timeline/read") return json(observationOpening(body.session_id, body.agent_id));
    if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
    if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, sessions.map(bindSession));
    if (["/api/sessions", "/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [], total: 0 });
    return route.fulfill({ status: 501, body: "{}" });
  });
  await page.goto(`${origin}/#/chat/${sessions[0].id}`);
  await page.locator('.cm-content[contenteditable="true"]').waitFor();
  return errors;
}
