/**错误文案表：code → 双语模板。
 *
 * 模板里的 {name} 是参数占位，渲染时替换。en 是 fallback：查不到语言或
 * 查不到 code 时用英文，保证任何请求都拿到可读消息。
 * 新增错误先在这里登记 code，路由里只引用 code + params，不内联文案。
 */
export const ERROR_MESSAGES: Record<string, { en: string; "zh-CN": string }> = {
  // 通用参数
  INVALID_ARGUMENT: { en: "Invalid argument", "zh-CN": "参数无效" },
  INVALID_REQUEST: { en: "Invalid request", "zh-CN": "请求无效" },
  BAD_REQUEST: { en: "Bad request", "zh-CN": "请求格式错误" },
  MISSING_FIELD: {
    en: "Field {field} is required",
    "zh-CN": "{field} 必填",
  },
  RESOURCE_NOT_FOUND: { en: "Resource not found", "zh-CN": "资源不存在" },
  SESSION_NOT_FOUND: { en: "Session not found", "zh-CN": "会话不存在" },
  NOT_FOUND: { en: "Not found", "zh-CN": "不存在" },
  UNAUTHORIZED: { en: "Unauthorized", "zh-CN": "未授权" },
  FORBIDDEN: { en: "Forbidden", "zh-CN": "无权访问" },
  INTERNAL_ERROR: { en: "Internal error", "zh-CN": "内部错误" },

  // 引擎与注册
  ENGINE_NOT_REGISTERED: {
    en: "Engine not registered",
    "zh-CN": "引擎未注册",
  },
  ENGINE_UNREACHABLE: {
    en: "Engine unreachable: {detail}",
    "zh-CN": "引擎不可达：{detail}",
  },
  DEFAULT_AGENT_UNINITIALIZED: {
    en: "Default main agent not initialized; restart the backend",
    "zh-CN": "默认主智能体尚未初始化，请重启后端",
  },

  // 会话与消息
  REQUEST_ID_INVALID: {
    en: "request_id must be a stable non-empty ASCII string (max 128 chars)",
    "zh-CN": "request_id 必须是稳定的非空ASCII字符串（最多128字符）",
  },
  AGENT_ID_REQUIRED: { en: "agent_id is required", "zh-CN": "agent_id 必填" },
  PROCESS_ID_REQUIRED: {
    en: "process_id is required",
    "zh-CN": "process_id 必填",
  },
  SESSION_ID_REQUIRED: {
    en: "session_id is required",
    "zh-CN": "session_id 必填",
  },
  ID_REQUIRED: { en: "id is required", "zh-CN": "id 必填" },
  TITLE_INVALID: {
    en: "title must be a string or null",
    "zh-CN": "title 必须是字符串或 null",
  },

  // 产品注册
  ENGINE_URL_INVALID: {
    en: "engine_url is not a valid URL",
    "zh-CN": "engine_url 不是合法 URL",
  },
  ENGINE_REQUEST_FAILED: {
    en: "Engine request failed",
    "zh-CN": "引擎请求失败",
  },
  ENGINE_URL_SCHEME_INVALID: {
    en: "engine_url only supports http/https",
    "zh-CN": "engine_url 仅支持 http/https",
  },
  PRODUCT_ALREADY_REGISTERED: {
    en: "Product already registered; unbind the existing credentials before registering again",
    "zh-CN": "已有注册凭证，需先解绑后才能重新注册",
  },
  ENGINE_REGISTER_FAILED: {
    en: "Engine registration failed",
    "zh-CN": "引擎注册失败",
  },
  ENGINE_ROTATE_FAILED: {
    en: "Engine key rotation failed",
    "zh-CN": "密钥轮换失败",
  },

  // 参数形状
  BOOLEAN_FIELD_REQUIRED: {
    en: "{field} must be a boolean",
    "zh-CN": "{field} 必须是布尔值",
  },
  OBJECT_FIELD_REQUIRED: {
    en: "{field} must be an object",
    "zh-CN": "{field} 必须是对象",
  },
  OBJECT_OR_NULL_FIELD_REQUIRED: {
    en: "{field} must be an object or null",
    "zh-CN": "{field} 必须是对象或 null",
  },
  NON_EMPTY_STRING_FIELD_REQUIRED: {
    en: "{field} must be a non-empty string",
    "zh-CN": "{field} 必须是非空字符串",
  },
  IDS_REQUIRED: { en: "ids is required", "zh-CN": "ids 必填" },
  NOT_IMPLEMENTED: {
    en: "The engine SDK does not expose a subagent stop API yet (requires an @anywhere-x/engine-sdk version with stopSubagent)",
    "zh-CN": "引擎 SDK 尚未提供子代理停止接口（需要包含 stopSubagent 的 @anywhere-x/engine-sdk）",
  },
  VALIDATION_FAILED: { en: "Validation failed", "zh-CN": "校验失败" },
  INVALID_CONFIG: {
    en: "Invalid configuration",
    "zh-CN": "配置无效",
  },

  // 设备
  DEVICE_FIELDS_REQUIRED: {
    en: "device_id, name and a standard device type are required",
    "zh-CN": "device_id、name 和标准设备类型必填",
  },
  DEVICE_ID_AND_SANDBOX_REQUIRED: {
    en: "device id and the sandbox switch are required",
    "zh-CN": "设备 ID 和沙箱开关必填",
  },
  DEVICE_ID_EXISTS: {
    en: "Device ID already exists",
    "zh-CN": "设备 ID 已存在",
  },
  DEVICE_ID_IMMUTABLE: {
    en: "A device identifier cannot be changed after creation",
    "zh-CN": "设备标识创建后不可修改",
  },
  DEVICE_TYPE_UNKNOWN: { en: "Unknown device type", "zh-CN": "设备类型未知" },
  DEVICE_NOT_FOUND: { en: "Device not found", "zh-CN": "设备不存在" },
  DEVICE_ROOT_PATH_INVALID: {
    en: "Local device config only accepts a valid root_path",
    "zh-CN": "Local 设备配置仅接受有效 root_path",
  },
  DEVICE_ROOT_PATH_NOT_ABSOLUTE: {
    en: "root_path must be an absolute path",
    "zh-CN": "root_path 必须为绝对路径",
  },
  DEVICE_TIMEOUTS_RETIRED: {
    en: "Device timeouts are retired and not part of the current engine config",
    "zh-CN": "设备 timeouts 已退役，不是当前引擎配置",
  },
  BUILTIN_DEVICE_READONLY: {
    en: "The local device is built in; it does not need editing",
    "zh-CN": "本机是产品内置设备，无需编辑",
  },
  BUILTIN_DEVICE_NOT_DELETABLE: {
    en: "The local device is built in and cannot be deleted",
    "zh-CN": "本机是产品内置设备，不可删除",
  },

  // 供应商与模型
  PROVIDER_CREATE_CONFLICT: { en: "This provider was already saved with different settings. Reopen the provider to review it.", "zh-CN": "此供应商已按不同配置保存，请重新打开供应商检查。" },
  PROVIDER_MODELS_URL_INVALID: { en: "The provider URL is invalid. Check its address.", "zh-CN": "供应商地址无效，请检查地址。" },
  PROVIDER_MODELS_AUTH_FAILED: { en: "Provider authentication failed. Check the key and model-list permission.", "zh-CN": "供应商鉴权失败，请检查密钥及模型列表权限。" },
  PROVIDER_MODELS_UNSUPPORTED: { en: "This endpoint does not support model listing. Add models manually.", "zh-CN": "该端点不支持模型列表，可手动添加。" },
  PROVIDER_MODELS_TIMEOUT: { en: "Model discovery timed out. Retry or add models manually.", "zh-CN": "获取模型超时，可以重试或手动添加。" },
  PROVIDER_MODELS_NETWORK: { en: "The provider could not be reached. Retry or add models manually.", "zh-CN": "暂时无法连接供应商，可以重试或手动添加。" },
  PROVIDER_MODELS_RESPONSE_INVALID: { en: "The provider returned an invalid model list. Retry or add models manually.", "zh-CN": "供应商返回的模型列表格式无效，可重试或手动添加。" },
  PROVIDER_MODELS_TOO_LARGE: { en: "The provider model list is too large to retrieve completely. Add models manually.", "zh-CN": "供应商模型列表过大，无法完整获取，可手动添加。" },
  PROVIDER_MODELS_REDIRECT: { en: "The provider model endpoint redirected. Check the configured address.", "zh-CN": "供应商模型接口发生重定向，请检查配置地址。" },
  PROVIDER_MODELS_UPSTREAM_FAILED: { en: "The provider could not return its model list. Retry or add models manually.", "zh-CN": "供应商暂时无法返回模型列表，可重试或手动添加。" },
  MODEL_IMPORT_INVALID: { en: "The selected model configuration is invalid. Refresh the list or add models manually.", "zh-CN": "选中模型的配置无效，请重新获取列表或手动添加。" },
  PROVIDER_FIELDS_REQUIRED: {
    en: "name and provider_type are required",
    "zh-CN": "name 和 provider_type 必填",
  },
  PROVIDER_TYPE_INVALID: {
    en: "provider_type must be one of: {allowed}",
    "zh-CN": "provider_type 必须是: {allowed}",
  },
  PROVIDER_ID_REQUIRED: {
    en: "provider_id is required (create a provider first)",
    "zh-CN": "provider_id 必填（请先创建供应商）",
  },
  PROVIDER_NOT_FOUND: { en: "Provider not found", "zh-CN": "供应商不存在" },
  PROVIDER_DISABLED: {
    en: "The provider of this model is disabled: enable the provider or choose another model",
    "zh-CN": "该模型所属供应商已禁用：请启用供应商或更换模型",
  },
  PROVIDER_HAS_RESPONSES_MODELS: {
    en: "This provider still has Responses API models ({model}); switch their api_format to chat before changing the provider type",
    "zh-CN": "该供应商下存在 Responses API 模型（{model}），请先将这些模型的 api_format 调整为 chat 再更改供应商类型",
  },
  MODEL_NOT_FOUND: { en: "Model not found", "zh-CN": "模型不存在" },
  API_FORMAT_INVALID: {
    en: "api_format must be chat or responses",
    "zh-CN": "api_format 必须是 chat 或 responses",
  },
  RESPONSES_NEEDS_OPENAI_PROVIDER: {
    en: "The Responses API currently only supports OpenAI-type providers",
    "zh-CN": "Responses API 目前仅支持 OpenAI 类型供应商",
  },
  CONTEXT_SIZE_INVALID: {
    en: "Context window accepts 1M / 200K / a plain number, and must be at least {min}",
    "zh-CN": "上下文窗口支持 1M / 200K / 纯数字，且不小于 {min}",
  },
  MODEL_POLICY_INVALID: { en: "Invalid model policy", "zh-CN": "模型策略无效" },
  MODEL_CONFIG_REQUIRED: {
    en: "No usable model configuration: pick a model before sending",
    "zh-CN": "缺少可用的模型配置：请先选择模型后再发送",
  },

  // MCP / 技能 / 子智能体 / 规则
  MCP_NOT_FOUND: { en: "MCP {name} not found", "zh-CN": "MCP {name} 不存在" },
  MCP_CONFIG_INVALID: { en: "Invalid MCP config", "zh-CN": "MCP 配置无效" },
  UNKNOWN_MCP_STATE_KEY: {
    en: "Unknown MCP state_key: {key}",
    "zh-CN": "未知 MCP state_key: {key}",
  },
  BROWSER_MCP_LOCKED: {
    en: "「{name}」is a browser-type MCP and is disabled while the built-in browser is on; turn the built-in browser off in Settings → Browser to enable it",
    "zh-CN": "「{name}」是浏览器类 MCP，内置浏览器开启期间已禁用；可在 设置 → 浏览器 关闭内置浏览器后启用",
  },
  UNKNOWN_SKILL_STATE_KEY: {
    en: "Unknown Skill state_key: {key}",
    "zh-CN": "未知 Skill state_key: {key}",
  },
  BUILTIN_SKILL_NOT_DISABLEABLE: {
    en: "Built-in skill {name} cannot be disabled",
    "zh-CN": "内置技能 {name} 不可禁用",
  },
  UNKNOWN_RULE_STATE_KEY: {
    en: "Unknown Rule state_key: {key}",
    "zh-CN": "未知 Rule state_key: {key}",
  },
  SUBAGENT_NOT_FOUND: { en: "Subagent not found", "zh-CN": "子智能体不存在" },
  SUBAGENT_SAVE_FAILED: { en: "Save failed", "zh-CN": "保存失败" },
  INVALID_SUBAGENT_DEFINITION: {
    en: "Request body must be a subagent definition object",
    "zh-CN": "请求体必须是子智能体定义对象",
  },
  BUILTIN_SUBAGENT_NOT_TOGGLEABLE: {
    en: "Built-in subagents cannot be enabled or disabled",
    "zh-CN": "产品内置子智能体不可启停",
  },

  // 会话
  AGENT_NOT_FOUND: { en: "Agent not found", "zh-CN": "智能体不存在" },
  BLOCK_FIELDS_REQUIRED: {
    en: "block_id and outcome are required",
    "zh-CN": "block_id 和 outcome 必填",
  },
  OUTCOME_NOT_IN_VOCABULARY: {
    en: "outcome '{outcome}' is not in the closed outcome vocabulary (approved/rejected/resolved/timed_out/cancelled)",
    "zh-CN": "outcome '{outcome}' 不是封闭词表里的结论（approved/rejected/resolved/timed_out/cancelled）",
  },
  APPROVAL_OUTCOME_INVALID: {
    en: "An approval outcome can only be approved / rejected",
    "zh-CN": "审批的结论只能是 approved / rejected",
  },
  WAIT_OUTCOME_INVALID: {
    en: "A tool-wait outcome can only be resolved / timed_out / cancelled",
    "zh-CN": "工具等待的结论只能是 resolved / timed_out / cancelled",
  },
  ARCHIVE_BLOCKED: {
    en: "The session cannot be archived right now",
    "zh-CN": "会话当前无法归档",
  },

  // 文件
  LOCATION_FIELDS_REQUIRED: {
    en: "deviceId and path are required",
    "zh-CN": "缺少 deviceId 或 path",
  },
  RANGE_PARAMS_INVALID: {
    en: "offset/length must be non-negative integers",
    "zh-CN": "offset/length 必须是非负整数",
  },
  PATH_NOT_FOUND: { en: "File not found: {path}", "zh-CN": "文件不存在: {path}" },
  BROWSER_LOCATIONS_UNAVAILABLE: {
    en: "Cannot read this device's common folders",
    "zh-CN": "无法读取该设备的常用目录",
  },
  FILE_TOO_LARGE: {
    en: "File exceeds the upload size limit ({limit}MB)",
    "zh-CN": "文件超出上传大小限制（{limit}MB）",
  },
};

/**按 code 渲染错误消息；params 替换 {name} 占位。
 *
 * lang 查不到对应文案时回退英文；code 未登记时返回 code 本身（可读且可排查）。
 */
export function renderError(
  code: string,
  lang: string,
  params: Record<string, string | number> = {},
): string {
  const entry = ERROR_MESSAGES[code];
  let template: string;
  if (!entry) {
    template = code;
  } else {
    const byLang = entry as Record<string, string>;
    template = byLang[lang] ?? entry.en;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}
