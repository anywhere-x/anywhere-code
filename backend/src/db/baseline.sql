-- Product database baseline. Fresh databases use the complete schema; the product owns incremental upgrades.
-- This file is the sole authority for tables, indexes, triggers and the schema version.
CREATE TABLE IF NOT EXISTS engine_connections (
  connection_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('builtin_local', 'manual_remote')),
  endpoint TEXT NOT NULL,
  product_id TEXT NOT NULL,
  connection_revision TEXT NOT NULL,
  product_auth_version TEXT NOT NULL,
  product_key_version TEXT NOT NULL,
  engine_api_version TEXT NOT NULL,
  client_sdk_version TEXT NOT NULL,
  endpoint_policy TEXT NOT NULL,
  principal_scope TEXT NOT NULL,
  engine_subject TEXT NOT NULL,
  transport_key_revision TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active', 'removed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_engine_connections_owner ON engine_connections(owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_engine_connections_builtin ON engine_connections(owner_user_id, kind) WHERE kind = 'builtin_local';
-- ENGINE_LOCAL_DEVICE_SCHEMA_V3_BEGIN
-- engine_resource_sharing.scope has two values since schema v3:
--   configuration_snapshot: this Engine may receive the product's model, rule, skill and subagent configuration.
--   local_device: this computer may act as a device for this Engine. On by default for every remote connection.
-- Comments are kept out of the table body: SQLite stores a CREATE TABLE statement verbatim, including its
-- comments, and startup compares that stored text with this baseline.
CREATE TABLE IF NOT EXISTS engine_resource_sharing (
  owner_user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES engine_connections(connection_id),
  scope TEXT NOT NULL CHECK(scope IN ('configuration_snapshot', 'local_device')),
  PRIMARY KEY(owner_user_id, connection_id, scope)
);
-- ENGINE_LOCAL_DEVICE_SCHEMA_V3_END
CREATE TABLE IF NOT EXISTS engine_local_registrations (
  owner_user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sealed_json TEXT,
  PRIMARY KEY(owner_user_id),
  UNIQUE(owner_user_id, connection_id)
);
CREATE TABLE IF NOT EXISTS engine_credential_vault (
  credential_ref TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES engine_connections(connection_id),
  product_id TEXT NOT NULL,
  product_auth_version TEXT NOT NULL,
  product_key_version TEXT NOT NULL,
  principal_scope TEXT NOT NULL,
  sealed_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- Host-owned physical device identity and operation bearer. Never exposed by the connection API.
CREATE TABLE IF NOT EXISTS engine_reverse_devices (
  owner_user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  device_ref TEXT NOT NULL,
  engine_url TEXT NOT NULL,
  device_id TEXT NOT NULL UNIQUE,
  endpoint TEXT,
  sealed_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_user_id, connection_id, product_id, device_ref, engine_url)
);
-- Ownership evidence survives deletion of product metadata; no history cascade.
CREATE TABLE IF NOT EXISTS engine_session_bindings (
  product_session_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES engine_connections(connection_id),
  product_id TEXT NOT NULL,
  engine_session_id TEXT NOT NULL,
  main_agent_id TEXT NOT NULL,
  binding_revision TEXT NOT NULL,
  UNIQUE(connection_id, product_id, engine_session_id)
);
CREATE TRIGGER IF NOT EXISTS engine_session_binding_immutable
BEFORE UPDATE ON engine_session_bindings BEGIN SELECT RAISE(ABORT, 'Engine session binding is immutable'); END;

CREATE TABLE IF NOT EXISTS product_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  product_code TEXT NOT NULL,
  private_key TEXT NOT NULL,
  engine_url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Back up credentials before re-registration; lost private keys cannot be reissued.
CREATE TABLE IF NOT EXISTS product_credentials_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_code TEXT NOT NULL,
  private_key TEXT NOT NULL,
  engine_url TEXT,
  replaced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  title TEXT,
  group_name TEXT,
  project_path TEXT,
  project_id TEXT,
  model_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  forked_from_session_id TEXT,
  forked_from_reply_id TEXT,
  -- Snapshot: [{id, name, device_id, path}].
  workspaces TEXT NOT NULL DEFAULT '[]',
  active_workspace_id TEXT,
  last_read_completed_run_id TEXT,
  last_read_completed_rev INTEGER NOT NULL DEFAULT 0,
  -- Retired rule storage; never read or delivered.
  accepted_permission_rules TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_pinned ON sessions(pinned DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_owner_list ON sessions(owner_user_id, archived, pinned, updated_at);
CREATE INDEX IF NOT EXISTS idx_sessions_owner_cursor ON sessions(owner_user_id, archived, pinned DESC, updated_at DESC, id DESC);

-- Product-owned right-panel resources, independent of engine parent/fork relationships.
-- Deleted side IDs remain owner-scoped receipts until their host is permanently removed.
CREATE TABLE IF NOT EXISTS session_side_chats (
  side_session_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  host_session_id TEXT NOT NULL REFERENCES sessions(id),
  state TEXT NOT NULL CHECK(state IN ('active', 'deleted')),
  created_at TEXT NOT NULL,
  CHECK(side_session_id <> host_session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_side_chats_host ON session_side_chats(owner_user_id, host_session_id, state);
-- Reserve before engine archive: an ambiguous engine success/local-commit failure must
-- never allow new resources to reopen while cleanup is pending across process restarts.
CREATE TABLE IF NOT EXISTS session_resource_closures (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('requested', 'archive_confirmed'))
);

-- Product navigation registry. Unregistering a project does not delete disk data or sessions.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_sort ON projects(sort_order ASC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_user_id);
CREATE TABLE IF NOT EXISTS project_workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, device_id, path)
);
CREATE INDEX IF NOT EXISTS idx_project_workspaces_project ON project_workspaces(project_id, sort_order ASC);

-- The product owns Agent configuration. The built-in persona lives in code.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  name TEXT NOT NULL,
  description TEXT,
  tool_ids TEXT DEFAULT NULL,
  skill_ids TEXT NOT NULL DEFAULT '[]',
  context_config TEXT NOT NULL DEFAULT '{}',
  limit_config TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_updated ON agents(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(owner_user_id);
CREATE TABLE IF NOT EXISTS settings (
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, key)
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL,
  base_url TEXT,
  api_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_providers_owner ON providers(owner_user_id);
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  provider_id TEXT,
  model TEXT NOT NULL,
  api_format TEXT NOT NULL DEFAULT 'chat',
  api_key TEXT,
  base_url TEXT,
  provider TEXT,
  context_size INTEGER,
  definition TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_owner ON models(owner_user_id);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'local-user',
  device_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'http',
  workspace TEXT NOT NULL DEFAULT '',
  base_url TEXT,
  headers TEXT NOT NULL DEFAULT '{}',
  timeouts TEXT NOT NULL DEFAULT '{}',
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  sandbox_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_user_id);

CREATE TABLE IF NOT EXISTS terminals (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  session_id TEXT,
  label TEXT,
  cwd TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  -- Product configuration reference, never a physical device identity.
  device_id TEXT NOT NULL,
  -- NULL pairs retain unresolved metadata; only verified Runtime facts fill these.
  stable_device_id TEXT,
  runtime_instance_id TEXT,
  runtime_terminal_id TEXT NOT NULL,
  next_resize_seq INTEGER NOT NULL DEFAULT 0
    CHECK(typeof(next_resize_seq) = 'integer' AND next_resize_seq >= 0 AND next_resize_seq <= 9007199254740991),
  root TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((stable_device_id IS NULL AND runtime_instance_id IS NULL) OR
    (stable_device_id IS NOT NULL AND runtime_instance_id IS NOT NULL AND length(stable_device_id) > 0 AND length(runtime_instance_id) > 0)),
  UNIQUE(owner_user_id, device_id, stable_device_id, runtime_instance_id, runtime_terminal_id)
);
CREATE INDEX IF NOT EXISTS idx_terminals_owner ON terminals(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_terminals_session_order ON terminals(owner_user_id, session_id, sort_order, created_at);
CREATE TABLE IF NOT EXISTS agent_exec_env_settings (
  owner_user_id TEXT PRIMARY KEY,
  public_env_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_exec_env (
  owner_user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  env_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, device_id)
);
-- Encrypted values use a filesystem key, never a database key.
CREATE TABLE IF NOT EXISTS session_device_exec_env (
  owner_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  env_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, session_id, device_id)
);

-- Owner-local directory revisions change atomically with metadata; read receipts are independent.
CREATE TABLE IF NOT EXISTS session_catalog_revisions (
  owner_user_id TEXT PRIMARY KEY,
  epoch TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS session_catalog_insert AFTER INSERT ON sessions BEGIN
  INSERT INTO session_catalog_revisions(owner_user_id,revision) VALUES (NEW.owner_user_id,1)
  ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS session_catalog_delete AFTER DELETE ON sessions BEGIN
  INSERT INTO session_catalog_revisions(owner_user_id,revision) VALUES (OLD.owner_user_id,1)
  ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS session_catalog_update
AFTER UPDATE OF owner_user_id,agent_id,title,group_name,project_path,project_id,pinned,archived,created_at,updated_at,forked_from_session_id,forked_from_reply_id,workspaces,active_workspace_id ON sessions
BEGIN
  INSERT INTO session_catalog_revisions(owner_user_id,revision) VALUES (OLD.owner_user_id,1)
  ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
  INSERT INTO session_catalog_revisions(owner_user_id,revision)
    SELECT NEW.owner_user_id,1 WHERE NEW.owner_user_id != OLD.owner_user_id
    ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS session_catalog_binding_insert AFTER INSERT ON engine_session_bindings BEGIN
  INSERT INTO session_catalog_revisions(owner_user_id,revision) VALUES (NEW.owner_user_id,1)
  ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS session_catalog_binding_delete AFTER DELETE ON engine_session_bindings BEGIN
  INSERT INTO session_catalog_revisions(owner_user_id,revision) VALUES (OLD.owner_user_id,1)
  ON CONFLICT(owner_user_id) DO UPDATE SET revision=revision+1;
END;


PRAGMA user_version = 1;
