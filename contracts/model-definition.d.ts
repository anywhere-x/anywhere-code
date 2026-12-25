/** Product model definition: catalogue suggestions are copied here, never merged at run time. */
export type ModelHeaderValue = string | { secret: string };
export interface ModelWire {
  parameters?: Record<string, unknown>;
  extra_body?: Record<string, unknown>;
  extra_headers?: Record<string, ModelHeaderValue>;
  response_header_forwarding?: Record<string, string>;
}
export interface ModelThinkingLevel extends ModelWire {
  name: string;
}
export interface ModelDefinition extends ModelWire {
  catalog_ref?: string;
  /** Account-authored guidance for selecting this model. */
  usage_notes?: string;
  input_types: string[];
  capabilities: { tool_calling: boolean; custom_tools?: boolean; structured_output: boolean; reasoning: boolean };
  parameters: Record<string, unknown>;
  extra_body: Record<string, unknown>;
  extra_headers: Record<string, ModelHeaderValue>;
  response_header_forwarding: Record<string, string>;
  thinking: { supports_off: boolean; off: ModelWire; levels: ModelThinkingLevel[]; /** Position of the independent off option among levels; absent means first. */ off_position?: number };
}
export interface ModelCatalogEntry {
  id: string;
  provider_id: string;
  provider_name: string;
  model: string;
  name: string;
  context_size: number;
  definition: ModelDefinition;
}
export interface ModelCatalogSnapshot {
  items: ModelCatalogEntry[];
  source: "online" | "cache" | "unavailable";
}

export interface ModelCatalogResult extends ModelCatalogSnapshot {
  recommendation: ModelCatalogEntry | null;
}

export interface ModelImportItem {
  model: string;
  context_size: number;
  definition: ModelDefinition;
}
export interface DiscoveredProviderModel extends ModelImportItem {
  already_added: boolean;
  catalog_match: "matched" | "ambiguous" | "unmatched";
  /** Complete selectable entries, present only when catalog_match is ambiguous. */
  candidates?: ModelCatalogEntry[];
}
export interface ProviderModelsResult {
  items: DiscoveredProviderModel[];
  catalog_source: ModelCatalogResult["source"];
}
export interface ProviderModelsImportRequest {
  api_format: "chat" | "responses";
  items: ModelImportItem[];
}
export interface ProviderModelsImportResult {
  created: Array<{ id: string; model: string }>;
  skipped: Array<{ id: string; model: string }>;
}
export interface ProviderConnectionDraft {
  provider_type: "openai" | "anthropic";
  base_url?: string;
  api_key?: string;
}
export interface ProviderDraftModelsRequest extends ProviderConnectionDraft {
  api_format: ProviderModelsImportRequest["api_format"];
}
export interface ProviderCreateWithModelsRequest extends ProviderConnectionDraft {
  name: string;
  models: ProviderModelsImportRequest;
  request_id: string;
}
export interface ProviderCreateWithModelsResult {
  id: string;
  created: boolean;
  models: ProviderModelsImportResult;
}
export type ProviderModelsErrorCode =
  | "PROVIDER_CREATE_CONFLICT"
  | "PROVIDER_MODELS_URL_INVALID" | "PROVIDER_MODELS_AUTH_FAILED"
  | "PROVIDER_MODELS_UNSUPPORTED" | "PROVIDER_MODELS_TIMEOUT"
  | "PROVIDER_MODELS_NETWORK" | "PROVIDER_MODELS_RESPONSE_INVALID"
  | "PROVIDER_MODELS_TOO_LARGE" | "PROVIDER_MODELS_REDIRECT"
  | "PROVIDER_MODELS_UPSTREAM_FAILED" | "MODEL_IMPORT_INVALID";
