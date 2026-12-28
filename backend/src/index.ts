/**Product backend entry point — Express + TypeScript. */

import express from "express";
import { bindParentControl } from "./parent-control";
import cors from "cors";
import path from "path";
import os from "node:os";
import { getDb, closeDb } from "./db";
import { productConfig, productEnv } from "./config";
import {
  originGuard,
  corsOriginFilter,
  hostGuard,
  buildAllowedHostHeaders,
  buildAllowedOrigins,
} from "./middleware/origin-guard";
import { authMiddleware } from "./middleware/auth";
import { createDesktopLoopbackGuard } from "./middleware/desktop-loopback";
import { embeddedEngineStatus, startEmbeddedEngine, stopEmbeddedEngine } from "./services/engine/runtime";
import { configureProductLocalRuntimeScope, closeLocalTerminalRuntime, localProductDevice, preparedLocalDeviceExecutable } from "./services/local-device-runtime";
import { closeSshDeviceHost, configureSshDeviceHost } from "./services/ssh-device-host";
import { DEVICE_OPERATION_GRANTS } from "@anywhere-x/device-protocol";
import authRoutes from "./routes/auth";
import permissionPresetRoutes from "./routes/permission-presets";
import sessionRoutes from "./routes/sessions";
import agentDeviceEnvRoutes from "./routes/agent-device-env";
import timelineRoutes from "./routes/timeline";
import agentRoutes from "./routes/agents";
import filesRoutes from "./routes/files";
import miscRoutes from "./routes/misc";
import modelRoutes from "./routes/resources_local";
import providerRoutes from "./routes/providers";
import toolRoutes from "./routes/tools";
import skillRoutes from "./routes/skills";
import ruleRoutes from "./routes/rules";
import subagentRoutes from "./routes/subagents";
import { createDeviceRoutes } from "./routes/devices";
import { createLocalDeviceRegistrationHandler } from "./routes/local-device-registration";
import projectRoutes from "./routes/projects";
import gitRoutes from "./routes/git";
import productToolsRoutes from "./routes/product-tools";
import terminalRoutes from "./routes/terminals";
import { createEngineConnectionsRouter } from "./routes/engine-connections";
import { createDeviceHostSelectionHandler } from "./routes/device-host-selection";
import { closeEngineReverseDevices, engineBackendServices, startEngineReverseDevices } from "./services/engine/backend-context";
import { readLocalWorkingCount } from "./services/engine/quit-status";
import { createEngineSessionContextMiddleware } from "./routes/engine-session-context";
import { initializeBuiltinEngineConnection, ensureBuiltinReferenceForPrincipal } from "./services/engine/builtin-connection";
import { defaultUserId } from "./services/default-user";
import { measureStartupPhase } from "./services/startup-timing";
import { canInitializeLocalEngineProfile, hasLocalEngineProfileHistory } from "./services/engine/local-profile-initialization";

/** This machine's NIC IPv4/IPv6 addresses (for extending the Host whitelist in LAN mode). */
function localInterfaceHosts(): string[] {
  try {
    const hosts: string[] = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const addr of list ?? []) {
        if (addr.family === "IPv4") hosts.push(addr.address);
        else if (addr.family === "IPv6") hosts.push(`[${addr.address}]`);
      }
    }
    return hosts;
  } catch {
    return [];
  }
}

const app = express();
const { port: PORT, dataRoot: productDataRoot } = productConfig;

// Middleware.
// Host header whitelist guard (all methods): under DNS rebinding a same-origin GET triggers no CORS and carries no
// Origin, so both Origin defenses fail and JS can read the response — the Host header is the targeted defense.
// LAN deployments (non-loopback listening plus explicit confirmation) extend the whitelist to this machine's NIC IPs —
// rebinding to an intranet IP to attack through the victim's browser is still a threat, so it narrows to the real local addresses.
const HOST_BIND = process.env.HOST || "127.0.0.1";
const desktopLoopbackToken = process.env.ANYWHERE_DESKTOP_LOOPBACK_TOKEN;
// Keep the launch secret out of the environment inherited by later children.
delete process.env.ANYWHERE_DESKTOP_LOOPBACK_TOKEN;
const desktopLoopbackGuard = createDesktopLoopbackGuard(desktopLoopbackToken, HOST_BIND);
const LAN_ALLOWED =
  HOST_BIND !== "127.0.0.1" &&
  HOST_BIND !== "localhost" &&
  HOST_BIND !== "::1" &&
  productEnv("ALLOW_UNAUTHED_LAN") === "1";
const LAN_HOSTS = LAN_ALLOWED ? localInterfaceHosts() : [];
const hostAllowlist = LAN_ALLOWED ? buildAllowedHostHeaders(LAN_HOSTS) : undefined;
// The Origin/CORS defenses and the Host whitelist share the same NIC IPs: a LAN browser opens the frontend same-origin at
// http://<nic IP>:<port>, and only then do its writes and CORS pass — otherwise the deployment contract "any LAN device can
// read and write" would leave browsers with read-only access.
const lanOriginAllowlist = LAN_ALLOWED ? buildAllowedOrigins(LAN_HOSTS, PORT) : undefined;
app.use(hostGuard(hostAllowlist));
// CORS allows only local/same-origin Origins (desktop frontend and backend co-located; the dev frontend uses the localhost VITE port).
app.use(cors({ origin: corsOriginFilter(lanOriginAllowlist) }));
// Write Origin guard: POST/PUT/PATCH/DELETE from a non-whitelisted Origin returns 403;
// non-browser clients with no Origin header (curl / engine callbacks) pass.
app.use(originGuard(lanOriginAllowlist));
// Body limit 80mb: chat images carry base64 (which inflates to 4/3 of the decoded bytes), and
// the engine/frontend 50MiB cap on decoded images corresponds to a ~67MB JSON body in the worst case;
// 50mb would 413 at ~37.5MiB of original images, so the engine's friendly validation would never run.
app.use(express.json({ limit: "80mb" }));
app.use(express.urlencoded({ extended: true, limit: "80mb" }));

// Static files (frontend build output, production mode).
if (process.env.NODE_ENV === "production") {
  const frontendDist = path.join(__dirname, "..", "..", "frontend", "dist");
  app.use(express.static(frontendDist));
}

// User authentication middleware: with authentication on (ANYWHERE_AUTH_USER_INFO_URL present), /api/* requests
// exchange credentials for an identity and pre-compute req.authUserId; with it off it passes through (the single-user desktop status quo). The exempt
// surface (health / auth family / non-/api shell) is in middleware/auth.ts.
// MCP uses its own account-bound credential, independently of browser login cookies.
app.use("/api/product-tools/mcp", productToolsRoutes);
app.use("/api", desktopLoopbackGuard);
app.use(authMiddleware());

// Route registration. Resolve only after bootstrap initialized the configured product DB.
let engineConnectionsRouter: ReturnType<typeof createEngineConnectionsRouter> | undefined;
app.post("/api/engine-connections/device-host/selection", createDeviceHostSelectionHandler(engineBackendServices));
app.use("/api/engine-connections", (req, res, next) => {
  engineConnectionsRouter ??= createEngineConnectionsRouter(engineBackendServices().directory, principal => ensureBuiltinReferenceForPrincipal(engineBackendServices(), principal, defaultUserId()));
  engineConnectionsRouter(req, res, next);
});
app.use("/api/auth", authRoutes);
app.use("/api", permissionPresetRoutes);
app.use("/api/settings/device-env", agentDeviceEnvRoutes);
app.use("/api/sessions", createEngineSessionContextMiddleware(engineBackendServices, principal => ensureBuiltinReferenceForPrincipal(engineBackendServices(), principal, defaultUserId()), { metadataReadPaths: ["/", "/projects", "/metadata", "/catalog-version"] }));
app.use("/api/sessions", sessionRoutes);
// New-engine read paths: timeline / agent view / subagent view (for the frontend TimelineStore's full pull).
app.use("/api/sessions", timelineRoutes);
app.use("/api/agents", agentRoutes);
app.use("/api", miscRoutes);
app.use("/api/models", modelRoutes);
app.use("/api/providers", providerRoutes);
app.use("/api/tools", toolRoutes);
app.use("/api/skills", skillRoutes);
app.use("/api/rules", ruleRoutes);
app.use("/api/subagents", subagentRoutes);
app.post("/api/devices/local-registration-credentials", createLocalDeviceRegistrationHandler(engineBackendServices));
app.use("/api/devices", createDeviceRoutes(
  createEngineSessionContextMiddleware(engineBackendServices, principal => ensureBuiltinReferenceForPrincipal(engineBackendServices(), principal, defaultUserId())),
));
app.use("/api/projects", projectRoutes);
// Workspace git facts (branch/changes read via device exec; for the badge above the input box).
app.use("/api/git", gitRoutes);
app.use("/api/files", filesRoutes);
app.use("/api/terminals", terminalRoutes);
// Engine hook callbacks (their own Bearer token auth; not the product's user auth).

/**
 * Liveness probe: the listener is exposed only after bootstrap has finished, so \`ok\` says the
 * backend itself is up. \`engine\` is what the backend can say about the engine it owns: it is
 * restarted on its own after an unexpected exit, and is \`degraded\` until the replacement is ready.
 */
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, engine: embeddedEngineStatus() });
});

// SPA fallback (production mode).
if (process.env.NODE_ENV === "production") {
  app.get("*", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "..", "frontend", "dist", "index.html"));
  });
}

/**
  * Product backend startup initialization: first confirm the engine is reachable and the product credentials are valid, then make
  * sure the product-side default main agent exists, and only then allow the HTTP server to start. Any failure is fatal — exit the process.
 *
  * Design principle: the engine is a hard dependency of the product backend. If the engine is not running or the credentials are
  * invalid, blindly starting the HTTP server only shows the frontend a pile of 500s and hides the real root cause.
  * The right thing: verify the dependency is ready, then expose the service.
 */
const dbPath = path.join(productDataRoot, "product.db");

// The Windows desktop shell is the only host that injects the loopback token and starts this backend on
// 127.0.0.1 with authentication off; its retained builtin terminal is warmed for that shape alone.
const windowsDesktopTerminal = process.platform === "win32" && HOST_BIND === "127.0.0.1"
  && desktopLoopbackToken !== undefined && !productConfig.auth.authEnabled;

async function bootstrap(): Promise<void> {
  // Snapshot trusted installation facts before our own writes. Directory creation
  // alone is not history, and a failed first launch may already have a product DB.
  const initializeNewProfile = canInitializeLocalEngineProfile(productDataRoot);
  await measureStartupPhase("product_database", () => getDb(dbPath));
  // Package-owned resources are available before requests can inject their paths.
  try {
    await measureStartupPhase("builtin_skills", async () => {
      const { ensureBuiltinSkillsMaterialized } = await import("./services/skills-service");
      const { synced, pruned } = ensureBuiltinSkillsMaterialized();
      if (synced.length || pruned.length) {
        console.log(
          `[builtin-skills] materialized into the data root: synced=[${synced.join(", ")}]`
          + (pruned.length ? ` pruned=[${pruned.join(", ")}]` : ""),
        );
      }
    });
  } catch (err) {
    console.error(`[startup warning] failed to materialize built-in skills (ignored; startup continues): ${err}`);
  }
  try {
    await measureStartupPhase("builtin_subagents", async () => {
      const { ensureBuiltinSubagentsMaterialized } = await import("./services/subagents-service");
      const { synced, pruned } = ensureBuiltinSubagentsMaterialized();
      if (synced.length || pruned.length) {
        console.log(
          `[builtin-subagents] materialized into the data root: synced=[${synced.join(", ")}]`
          + (pruned.length ? ` pruned=[${pruned.join(", ")}]` : ""),
        );
      }
    });
  } catch (err) {
    console.error(`[startup warning] failed to materialize built-in subagents (ignored; startup continues): ${err}`);
  }

  // One explicit host policy for direct controllers and reverse connectors.
  // Engine per-tool permissions and sandbox enforcement still constrain each authorized request.
  const localRoot = process.platform === "win32" ? path.win32.parse(os.homedir()).root : "/";
  configureProductLocalRuntimeScope({
    operations: [...DEVICE_OPERATION_GRANTS],
    read_roots: [localRoot],
    write_roots: [localRoot],
    deny_roots: [],
    allow_unsandboxed: true,
  }, { allowWindowsDesktopTerminal: windowsDesktopTerminal });
  // Name the local Device executable once, before any connector asks for it synchronously. A Device
  // that is missing is reported where it is used; the rest of the product does not depend on it.
  await measureStartupPhase("local_device_executable", () => preparedLocalDeviceExecutable());
  // Check product-side local identity evidence before the shared owner can publish keys.
  const profile = { initializeNewProfile, hasHistoricalData: hasLocalEngineProfileHistory(getDb()) };
  try {
    // The built-in connection is the durable record every session is bound to, and the engine is
    // reached at a new address each time it is started. So the connection is settled from inside
    // the engine's own start - the first one and every replacement alike - rather than once here
    // after it: a replacement must never leave the product pointing at an engine that is gone.
    await measureStartupPhase("embedded_engine", () => startEmbeddedEngine({
      profile,
      onAddress: async endpoint => { await initializeBuiltinEngineConnection(engineBackendServices(), { ...profile, endpoint, principal: { owner_user_id: defaultUserId(), authentication_mode: "trusted_local_single_user", principal_epoch: "1" } }); },
    }));
    const artifacts = process.env.ANYWHERE_DESKTOP_RUST_DEVICE_RUNTIME;
    if (artifacts && path.isAbsolute(artifacts) && HOST_BIND === "127.0.0.1") {
      configureSshDeviceHost({ rustArtifactDirectory: artifacts });
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== "ENGINE_LOCAL_TRANSPORT_UNRESOLVED" && code !== "ENGINE_LEGACY_UNRESOLVED") throw error;
    console.warn(`[engine-runtime] ${code}: historical metadata remains available; offline ownership confirmation is required`);
  }

  // Initialization may degrade, but must finish before requests can use the default agent.
  try {
    await measureStartupPhase("default_agent", async () => {
      const { ensureDefaultAgent } = await import("./services/agent-service");
      await ensureDefaultAgent();
    });
  } catch (err) {
    console.error(`[startup warning] failed to initialize the default agent (ignored; startup continues): ${err}`);
  }

  // Restore only the profile owner's granted channels. A remote outage never delays startup.
  try {
    await measureStartupPhase("reverse_device_channels", () => startEngineReverseDevices());
  } catch (err) {
    console.error(`[startup warning] failed to start this computer's Engine device channels (ignored; startup continues): ${err}`);
  }
}

function reportBackendReadiness(status: "completed" | "failed"): void {
  const fact = `[startup] ${JSON.stringify({ phase: "backend_ready", status, launch_id: process.env.ANYWHERE_DEV_LAUNCH_ID ?? null, pid: process.pid, host: HOST_BIND, port: PORT })}`;
  if (status === "failed") console.error(fact);
  else console.log(fact);
}

let startupFailureReported = false;
async function startupFailed(err: unknown): Promise<void> {
  if (startupFailureReported) return;
  startupFailureReported = true;
  console.error(`[startup failed] initialization did not finish: ${err}`);
  // The product starts its own engine, so there is no endpoint for anyone to configure: what is
  // left to check is the profile the engine was started in. It is named here because nothing
  // prints it on a failed start.
  console.error(`The product starts its own Engine from the profile at ${productDataRoot}; there is no endpoint to configure.`);
  reportBackendReadiness("failed");
  // Release device connectors before shutting down the engine or its product credential store.
  await closeSshDeviceHost();
  try { await closeEngineReverseDevices(); } catch {
    console.error("[startup cleanup] product device exit unconfirmed; database and process remain open");
    startupFailureReported = false;
    return;
  }
  try { await stopEmbeddedEngine(); } catch { console.error("[startup cleanup] failed to stop the self-started Engine"); }
  try { await closeLocalTerminalRuntime(); } catch { console.error("[startup cleanup] failed to close local device resources"); }
  closeDb();
  process.exit(1);
}

// Startup sequence: initialize first (product registration + credential verification + product-side default agent),
// since the engine is a hard dependency — a failed initialization exits the process to avoid a half-dead state.
// The LAN confirmation gate comes earlier: a bad HOST is rejected before bootstrap runs (network round trips, credential
// persistence), so nothing is misled into initializing.
{
  const h = HOST_BIND;
  const loopback = h === "127.0.0.1" || h === "localhost" || h === "::1";
  if (!loopback && !LAN_ALLOWED) {
    console.error(
      `[startup refusal] HOST=${h} would expose the unauthenticated product API to the network. ` +
        `Set ANYWHERE_ALLOW_UNAUTHED_LAN=1 if you accept that risk.`,
    );
    reportBackendReadiness("failed");
    closeDb();
    process.exit(1);
  }
}
bootstrap()
  .then(() => {
        // HOST may be overridden (pass 0.0.0.0 explicitly for a LAN-reachable web deployment);
        // the default 127.0.0.1 listens on this machine only (desktop single-machine shape, no exposure on every NIC).
    const host = HOST_BIND;
    const loopbackHost =
      host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!loopbackHost) {
      console.warn(
        "WARNING: the product backend is listening on a non-loopback address; any host on the LAN can reach" +
          "every API without authentication (including file access and session history).",
      );
    }
    const announce = () => {
      console.log(`Product backend started: http://${host}:${PORT}`);
      console.log(`Database: ${dbPath}`);
      reportBackendReadiness("completed");
      if (windowsDesktopTerminal) {
        // One retained builtin controller, and never on the readiness path.
        // A real open races with this warm-up through the same binding promise.
        setTimeout(() => {
          if (shuttingDown) return;
          void localProductDevice(productConfig.localDeviceDataRoot, {
            kind: "direct_device", authorization_context_id: "desktop-terminal-prewarm",
          }).catch(() => { /* The next actual request receives its own failure or retries startup. */ });
        }, 250).unref();
      }
    };
    app.listen(PORT, host, announce).once("error", (err) => void startupFailed(err));
  })
  .catch(startupFailed);

// Graceful exit. In runtime mode stop the engine first (SIGTERM graceful exit: the engine closes HTTP and waits for background
// work to settle), then close the DB — reversed, the engine would write to an already-closed DB handle.
let shuttingDown = false;
async function shutdown(exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await closeSshDeviceHost();
  try {
    await closeEngineReverseDevices();
  } catch {
    console.error("[exit warning] product device exit unconfirmed; database and process remain open");
    shuttingDown = false;
    return;
  }
  try {
    await stopEmbeddedEngine();
  } catch (err) {
    console.error(`[exit warning] failed to stop the engine (ignored): ${err}`);
  }
  try {
    await closeLocalTerminalRuntime();
  } catch {
    console.error("[exit warning] failed to close local device resources");
  }
  closeDb();
  process.exit(exitCode);
}
bindParentControl(process, () => void shutdown(0), readLocalWorkingCount);
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

// Global backstop: no escaped async error should kill the BFF process.
// The BFF is a gateway shared by many clients, and high-frequency disconnects (SSE passthrough / engine disconnects) can produce
// uncaught rejections; this only logs and does not exit, keeping the BFF available to other clients.
// A failed startup initialization is still explicitly exit(1)'d by bootstrap's .catch and is not overridden here.
process.on("unhandledRejection", (reason) => {
  console.error(`[unhandledRejection] type=${reason instanceof Error ? reason.name : typeof reason}`);
});
process.on("uncaughtException", (err) => {
  console.error(`[uncaughtException] type=${err.name}`);
});
