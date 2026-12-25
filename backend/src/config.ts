import { httpDeviceToken } from "./services/device-headers";
import { normalizeDeviceRoot } from "./services/device-data-root";
import { normalizeDeviceTlsCa } from "./services/device-tls-config";
/**
  * The product-side unified configuration module.
 *
  * Config source priority (high to low):
  *   1. environment overrides (ANYWHERE_PRODUCT_DATA_ROOT / ANYWHERE_ENGINE_URL etc.)
  *   2. the YAML file pointed to by ANYWHERE_PRODUCT_CONFIG
  *   3. <selected data root>/product.yaml (profile-level persistent config)
  *   4. config/product-dev.yaml (repository-level dev config)
  *   5. config/product-prod.yaml (repository-level production config)
  * Relative data_root / devices.local_data_root paths resolve from the repository root.
 *
  * This removes the duplicated process.env reads previously scattered across index.ts / resource-paths.ts / project-resource-types.ts.
 */
import path from "path";
import os from "os";
import fs from "fs";
import * as yaml from "js-yaml";

// The backend compiles to CommonJS, so __dirname locates the repo root (two levels up from src/ or dist/: backend → repo root).
const _REPO_ROOT = path.resolve(__dirname, "..", "..");

export interface ProductDeviceDefinition {
  device_id: string;
  name: string;
  description?: string;
  type: "local" | "http";
  config?: Record<string, unknown>;
  endpoints?: { base_url: string; headers?: Record<string, string>; root_path?: string; tls_ca_pem?: string };
}

interface ProductConfigRaw {
  server?: { port?: number };
  engine?: {
    url?: string;
    runtime?: boolean;
    components?: Record<string, unknown>;
    python_dependencies_dir?: string;
  };
  data_root?: string;
  hooks?: { callback_base?: string };
  devices?: {
    local_data_root?: string;
    default_device_id?: string;
    instances?: ProductDeviceDefinition[];
  };
  auth?: {
    user_info_url?: string;
    login_base?: string;
    default_user_id?: string;
    session_cookie_name?: string;
    cache_ttl_ms?: number;
    timeout_ms?: number;
  };
}

/** Resolve a ~-prefixed path into an absolute path. */
function expandPath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Data paths in YAML and environment overrides are relative to the repository, never backend cwd. */
function resolveProductPath(value: string): string {
  return path.resolve(_REPO_ROOT, expandPath(value));
}

function defaultDataRoot(): string {
  // Only the packaged desktop host selects the App profile through an explicit root.
  return path.join(os.homedir(), ".anywhere-code-dev");
}

/** Read an existing deployment setting through its new name first. A present empty value also wins. */
export function productEnv(key: string): string | undefined {
  return process.env[`ANYWHERE_${key}`];
}

/** Read persistent config only from the selected profile, never another installation. */
function resolveConfigPath(): string | null {
  const explicit = productEnv("PRODUCT_CONFIG");
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`ANYWHERE_PRODUCT_CONFIG points to a config file that does not exist: ${explicit}`);
    return explicit;
  }
  const repositoryConfig = process.env.NODE_ENV === "production" ? "product-prod.yaml" : "product-dev.yaml";
  const selectedRoot = productEnv("PRODUCT_DATA_ROOT");
  const profileRoot = selectedRoot ? resolveProductPath(selectedRoot) : defaultDataRoot();
  return [path.join(profileRoot, "product.yaml"), path.join(_REPO_ROOT, "config", repositoryConfig)].find((candidate) => fs.existsSync(candidate)) ?? null;
}
const configPath = resolveConfigPath();
function loadConfigFile(): ProductConfigRaw {
  if (!configPath) return {};
  try {
    const raw: unknown = yaml.load(fs.readFileSync(configPath, "utf8")) ?? {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    return raw as ProductConfigRaw;
  } catch { throw new Error(`Product config could not be read or parsed: ${configPath}`); }
}

function expandEnvironment(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandEnvironment);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnvironment(v)]));
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const result = process.env[name];
    if (result === undefined) throw new Error(`Product config is missing environment variable: ${name}`);
    return result;
  });
}

const { devices: rawDevices, ...rawProduct } = loadConfigFile();
const { local_data_root, default_device_id, instances } = rawDevices ?? {};
// Only interpolate settings the device catalogue reads. An obsolete key must not require an environment variable.
const _raw = expandEnvironment({ ...rawProduct, devices: { local_data_root, default_device_id, instances } }) as ProductConfigRaw;

function deviceInstances(): ProductDeviceDefinition[] {
  const entries = _raw.devices?.instances || [];
  const seen = new Set<string>();
  return entries.map((entry) => {
    if (!entry.device_id || !entry.name || seen.has(entry.device_id) || !["local", "http"].includes(entry.type)) {
      throw new Error("Product device definitions are incomplete, have an unknown type, or repeat an ID");
    }
    seen.add(entry.device_id);
    for (const flag of ["agent_access", "process_sandbox", "sandbox_enabled", "timeouts", "resources_read_only"]) {
      if (Object.hasOwn(entry, flag)) throw new Error(`Device config ${flag} is retired or invalid; remove it and use the current device capability and permission config`);
    }
    if (entry.config && Object.hasOwn(entry.config, "resources_read_only")) throw new Error("resources_read_only is retired; remove this invalid setting");
    if (entry.endpoints && Object.hasOwn(entry.endpoints, "timeouts")) throw new Error("Device endpoints.timeouts is retired; remove this invalid setting");
    const result = structuredClone(entry);
    if (result.type === "local") {
      const root = result.config?.root_path;
      if (typeof root !== "string" || !root) throw new Error("A local device must specify root_path");
      result.config = { ...result.config, root_path: path.resolve(path.dirname(resolveConfigPath() || _REPO_ROOT), expandPath(root)) };

    } else if (!result.endpoints?.base_url) {
      throw new Error("An HTTP device must specify endpoints.base_url");
    } else {
      httpDeviceToken(result.endpoints.headers, result.device_id);
      const root = normalizeDeviceRoot(result.config?.root_path ?? result.endpoints.root_path);
      const ca = normalizeDeviceTlsCa(result.endpoints.tls_ca_pem ?? result.config?.tls_ca_pem, result.endpoints.base_url);
      result.config = { ...result.config, root_path: root, ...(ca ? { tls_ca_pem: ca } : {}) };
      result.endpoints.root_path = root;
      result.endpoints.tls_ca_pem = ca;
    }
    return result;
  });
}

export interface ProductConfig {
    /** The product backend's listening port. */
  port: number;
    /** The engine URL. */
  engineUrl: string;
    /** Runtime mode: the product starts the engine child process itself (@anywhere-x/engine-runtime) and ignores engineUrl. */
  engineRuntime: boolean;
  /** Complete engine infrastructure declaration; validated by the engine at startup. */
  engineComponents?: Record<string, unknown>;
    /** The product data root (absolute path). */
  dataRoot: string;
  /** Built-in local device runtime data; independently configurable from product storage. */
  localDeviceDataRoot: string;
  deviceInstances: ProductDeviceDefinition[];
  defaultDeviceId: string | null;
  resourceSourceDeviceId: string | null;
  /**
      * Base address for engine hook callbacks — the hook URL prefix registered with the engine.
      * 127.0.0.1 by default on desktop/single machine; when the engine moves to the cloud, set it to an address the engine can reach on the product side.
   */
  hookCallbackBase: string;
  /**
      * Forwarding authentication config. `authEnabled = Boolean(userInfoUrl)` — with no
      * userinfo address configured, authentication is off (no login, identity from defaultUserId); once configured, every
      * `/api/*` request (except the exempt surface) must pass AuthService credential verification.
      * There is no local login page: a deployment that turns this on supplies the credential through its gateway.
   */
  auth: {
    authEnabled: boolean;
    /**
          * The fallback user id for requests without an identity (the current user in unauthenticated mode; the engine JWT sub and the
          * namespace user segment take the same value). Defaults to the current OS login user name.
     */
    defaultUserId: string;
        /** Standard user-info endpoint (eunomia getUserInfo) — both the auth switch and the verdict authority. */
    userInfoUrl: string | null;
        /** Session credential cookie name. */
    sessionCookieName: string;
        /** User-info cache TTL (ms). */
    cacheTtlMs: number;
        /** Timeout for forwarding to the user-info endpoint (ms). */
    timeoutMs: number;
  };
}

function resolveDataRoot(): string {
  const envRoot = productEnv("PRODUCT_DATA_ROOT");
  if (envRoot) return resolveProductPath(envRoot);
  if (_raw.data_root) return resolveProductPath(_raw.data_root);
  return defaultDataRoot();
}

function readPositiveIntFromEnv(key: string): number | null {
  const parsed = parseInt(productEnv(key) || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readNonNegativeIntFromEnv(key: string): number | null {
  const parsed = parseInt(productEnv(key) || "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function systemLoginUser(): string {
  try {
    const username = os.userInfo().username?.trim();
    if (username) return username;
  } catch { /* report a useful configuration error below */ }
  throw new Error("Could not determine the current OS login user. Set ANYWHERE_DEFAULT_USER_ID explicitly.");
}

function resolveAuthConfig(): ProductConfig["auth"] {
  const userInfoUrl = (
    productEnv("AUTH_USER_INFO_URL")
    || _raw.auth?.user_info_url
    || ""
  ).trim();
  const cacheTtlMs = readNonNegativeIntFromEnv("AUTH_CACHE_TTL_MS")
    ?? _raw.auth?.cache_ttl_ms
    ?? 5 * 60 * 1000;
  const timeoutMs = readPositiveIntFromEnv("AUTH_TIMEOUT_MS")
    ?? _raw.auth?.timeout_ms
    ?? 10 * 1000;
  const defaultUserId = (
    productEnv("DEFAULT_USER_ID")
    || _raw.auth?.default_user_id
    || ""
  ).trim();
  return {
    authEnabled: userInfoUrl.length > 0,
    defaultUserId: defaultUserId || systemLoginUser(),
    userInfoUrl: userInfoUrl || null,
    sessionCookieName: (
      productEnv("AUTH_SESSION_COOKIE_NAME")
      || _raw.auth?.session_cookie_name
      || "Authorization"
    ),
    cacheTtlMs: Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : 5 * 60 * 1000,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10 * 1000,
  };
}

const _resolvedPort = parseInt(process.env.PORT || "", 10) || _raw.server?.port || 9001;
const _resolvedDataRoot = resolveDataRoot();

function resolveLocalDeviceDataRoot(): string {
  // A selected product profile must not inherit another profile's YAML device path.
  const configured = productEnv("LOCAL_DATA_ROOT")
    || (productEnv("PRODUCT_DATA_ROOT") ? undefined : _raw.devices?.local_data_root);
  if (configured === undefined) return path.join(_resolvedDataRoot, "devices", "local");
  if (typeof configured !== "string" || !configured.trim()) throw new Error("devices.local_data_root must be a non-empty directory");
  return resolveProductPath(configured);
}

/** A product connects to one current engine endpoint. */
function resolveEngineUrl(): string {
  const explicit = productEnv("ENGINE_URL");
  if (productEnv("ENGINE_URLS") !== undefined) {
    if (!explicit?.trim()) throw new Error("ENGINE_URLS is retired. Set a single ANYWHERE_ENGINE_URL.");
    console.warn("[config] ENGINE_URLS is retired and ignored. An explicit ANYWHERE_ENGINE_URL takes precedence.");
  }
  const value = explicit || _raw.engine?.url || "http://localhost:9000";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || value.includes(",") || /\s/.test(value)) throw new Error("invalid URL");
  } catch { throw new Error("ANYWHERE_ENGINE_URL / engine.url must be a single valid http(s) engine address"); }
  return value;
}

/** Runtime-mode switch: ANYWHERE_ENGINE_RUNTIME=1/0 overrides the config's engine.runtime. */
function resolveEngineRuntime(): boolean {
  const env = productEnv("ENGINE_RUNTIME");
  if (env === "1" || env === "true") return true;
  if (env === "0" || env === "false") return false;
  return Boolean(_raw.engine?.runtime);
}

/**
  * In runtime mode, write back the engine's real address (returned by startEngine, port self-chosen).
  * engineUrl is a constant resolved at module load; runtime mode updates it here after startup, and
  * connection.ts's engineBaseUrl() reads it fresh each time, so it always sees the current engine.
 */
export function setRuntimeEngineUrl(url: string): void {
  productConfig.engineUrl = url;
}

export const productConfig: ProductConfig = {
  port: _resolvedPort,
  engineUrl: resolveEngineUrl(),
  engineRuntime: resolveEngineRuntime(),
  engineComponents: _raw.engine?.components,
  dataRoot: _resolvedDataRoot,
  localDeviceDataRoot: resolveLocalDeviceDataRoot(),
  deviceInstances: deviceInstances(),
  defaultDeviceId: _raw.devices?.default_device_id || "local",
  // Product-global paths are read on this host, never interpreted on a workspace device.
  resourceSourceDeviceId: "local",
  hookCallbackBase: (
    productEnv("HOOK_CALLBACK_BASE")
    || _raw.hooks?.callback_base
    || `http://127.0.0.1:${_resolvedPort}`
  ).replace(/\/+$/, ""),
  auth: resolveAuthConfig(),
};

/**
  * Global resource root: the default user's home directory, overridable with ANYWHERE_GLOBAL_HOME for test isolation.
  * Unified here from resource-paths.ts and project-resource-types.ts.
 */
export function globalHome(): string {
  return productEnv("GLOBAL_HOME") || os.homedir();
}
