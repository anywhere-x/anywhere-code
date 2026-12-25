import assert from "node:assert/strict";
import test from "node:test";
import { buildDevicePayload, buildHttpsDeviceHostCheck, defaultDeviceRoot, deviceFormFrom, deviceWriteRequest, httpsAccessToken, validateDeviceForm } from "../src/components/settings/deviceSettingsForm";

function installForm() {
  return {
    ...deviceFormFrom(),
    type: "https-install" as const,
    name: " Rust Device ",
    host: "Server.Example.com",
    port: "2222",
    username: "operator",
    root_path: defaultDeviceRoot("https-install"),
  };
}

test("ordinary HTTPS installation checks the SSH host with the six request fields", () => {
  const form = installForm();
  assert.equal(validateDeviceForm(form), undefined);
  assert.deepEqual(buildHttpsDeviceHostCheck(form, "conn-1", "req-1"), {
    connection_id: "conn-1", request_id: "req-1", name: "Rust Device",
    ssh: { host: "server.example.com", port: 2222, username: "operator" },
    https_port: 9443, root_path: "~/.anywhere-code/device-ws",
  });
});

test("an unchanged installation draft keeps its target while an edited endpoint requires a fresh check", () => {
  const form = installForm();
  const request = buildHttpsDeviceHostCheck(form, "conn-1", "req-1");
  assert.deepEqual(buildHttpsDeviceHostCheck({ ...form }, "conn-1", "req-1"), request);
  assert.notDeepEqual(buildHttpsDeviceHostCheck({ ...form, host: "other.example.com" }, "conn-1", "req-1"), request);
});

const engines = [
  { connection_id: "local", endpoint: "http://127.0.0.1:9010/", product_id: "fixture-product" },
  { connection_id: "cloud", endpoint: "https://cloud.example.com/deployment", product_id: "cloud-product" },
];

test("a new WebSocket device must name an Engine that is already configured", () => {
  const form = { ...deviceFormFrom(), type: "ws" as const, name: "Cloud device", root_path: "/srv/device", device_token: "token",
    ws: { engine_url: "https://cloud.example.com/deployment", product_id: "cloud-product", endpoint: `dep_${"A".repeat(43)}` } };
  // With the configured Engines in hand, a target that names one of them is valid.
  assert.equal(validateDeviceForm(form, null, engines), undefined);
  // The same target is refused when no configured Engine matches it, and when the list is not available.
  assert.equal(validateDeviceForm(form, null, []), "settings.devices.ws.errEngine");
  assert.equal(validateDeviceForm(form, null), "settings.devices.ws.errEngine");
  // A different product on the right Engine is still not a configured Engine.
  assert.equal(validateDeviceForm({ ...form, ws: { ...form.ws, product_id: "other-product" } }, null, engines), "settings.devices.ws.errEngine");
  // The Engine matches once chosen; the endpoint is still checked on its own.
  assert.equal(validateDeviceForm({ ...form, ws: { ...form.ws, endpoint: "not-an-endpoint" } }, null, engines), "settings.devices.ws.errEndpoint");
});

test("choosing an Engine is what supplies a WebSocket device's address and product", () => {
  const form = { ...deviceFormFrom(), type: "ws" as const, name: "Cloud device", root_path: "/srv/device", device_token: "token",
    ws: { engine_url: "https://cloud.example.com/deployment", product_id: "cloud-product", endpoint: `dep_${"A".repeat(43)}` } };
  // The stored target is exactly the chosen Engine's address and product, plus the device's own endpoint.
  const payload = buildDevicePayload(form);
  assert.deepEqual(payload.ws, { engine_url: "https://cloud.example.com/deployment", product_id: "cloud-product", endpoint: `dep_${"A".repeat(43)}` });
  // A trailing slash on the Engine's address is the same Engine.
  const slash = { ...form, ws: { ...form.ws, engine_url: "https://cloud.example.com/deployment/" } };
  assert.equal(validateDeviceForm(slash, null, engines), undefined);
  // A device being edited already names its Engine; it does not need the list to be valid.
  const saved = { ...form, device_token: "", type: "ws", device_id: "dev_saved", headers_configured: false, enabled: true,
    ws: form.ws, created_at: "", updated_at: "" } as unknown as Parameters<typeof validateDeviceForm>[1];
  assert.equal(validateDeviceForm({ ...form, device_token: "" }, saved, []), undefined);
});

test("a manually added Runtime must present its access token; editing may leave it blank to keep the saved one", () => {
  const https = { ...deviceFormFrom(), type: "http" as const, name: "Existing Runtime", root_path: "/srv/device",
    base_url: "https://device.example.test:9443" };
  // New: the Runtime checks a token, so a device added by hand without one cannot be reached.
  assert.equal(validateDeviceForm({ ...https, device_token: "" }), "settings.devices.https.errTokenRequiredNew");
  assert.equal(validateDeviceForm({ ...https, device_token: "the-runtime-token" }), undefined);
  // Editing: the saved token is kept when this is left blank, as long as the address and CA are unchanged.
  // A saved device that holds a token reports it, without exposing the token itself.
  const saved = { ...https, device_id: "dev_saved", device_token: "", device_token_configured: true, headers_configured: false,
    enabled: true, tls_ca_pem: "", created_at: "", updated_at: "" } as unknown as Parameters<typeof validateDeviceForm>[1];
  assert.equal(validateDeviceForm({ ...https, device_token: "" }, saved), undefined);
  // But moving it to another address needs the token again: a token is issued for one address.
  assert.equal(validateDeviceForm({ ...https, device_token: "", base_url: "https://other.example.test:9443" }, saved), "settings.devices.https.errTokenRequired");
});

test("an access token pasted with its scheme in front is accepted, and the scheme is not sent", () => {
  const form = { ...deviceFormFrom(), type: "http" as const, name: "Pasted token", root_path: "/srv/device",
    base_url: "https://device.example.test:9443" };
  // A token copied with "Bearer " in front is the same credential as the bare token.
  for (const [typed, expected] of [["Bearer abc123", "abc123"], ["bearer abc123", "abc123"], ["BEARER abc123", "abc123"],
    ["  Bearer   abc123  ", "abc123"], ["abc123", "abc123"]]) {
    const draft = { ...form, device_token: typed };
    assert.equal(validateDeviceForm(draft), undefined, typed);
    const write = deviceWriteRequest(buildDevicePayload(draft), draft) as { device_token?: string };
    assert.equal(write.device_token, expected, typed);
  }
  // A scheme with nothing after it is not a token.
  assert.equal(validateDeviceForm({ ...form, device_token: "Bearer " }), "settings.devices.https.errTokenRequiredNew");
  // The rest of the token is kept exactly: the scheme is removed once and only at the start.
  assert.equal(httpsAccessToken("Bearer Bearer abc"), "Bearer abc");
  // A WebSocket device's token is the Engine's own string and is sent as it stands.
  const ws = { ...deviceFormFrom(), type: "ws" as const, name: "WS", root_path: "/srv/device", device_token: "Bearer ws-raw",
    ws: { engine_url: "https://cloud.example.com/deployment", product_id: "cloud-product", endpoint: `dep_${"A".repeat(43)}` } };
  assert.equal((deviceWriteRequest(buildDevicePayload(ws), ws) as { device_token: string }).device_token, "Bearer ws-raw");
});
