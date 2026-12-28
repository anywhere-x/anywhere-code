'use strict';
/**
 * One stable browser credential, shared by the product producer and the desktop consumer.
 *
 * `Authorization: Bearer anywhere-browser.<base64url JSON>`
 * where the JSON is `[audience, userId, [owner, connection, product, productSession, engineSession]]`.
 * The scope is readable text and carries no time, nonce or secret, so the header an Engine stored
 * with a Run is still exactly what the bridge expects after any restart. Authority is the Engine's
 * own per-call `_meta` (checked against this binding) and the bridge's current account, never a signature.
 */
const PREFIX = "anywhere-browser.";
const AUDIENCE = "anywhere-browser-service";
const FIELDS = ["owner_user_id", "connection_id", "product_id", "product_session_id", "engine_session_id"];
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TEXT = (value) => typeof value === "string" && value.trim() !== "" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);

function encode(userId, binding) {
  if (!userId) throw new Error("Browser call is missing the account");
  let fields = [];
  if (binding !== undefined) {
    if (!binding || Object.keys(binding).length !== FIELDS.length || !FIELDS.every(key => TEXT(binding[key]))
      || !SESSION_ID.test(binding.product_session_id) || !SESSION_ID.test(binding.engine_session_id)) {
      throw new Error("Browser credential requires a valid account session binding");
    }
    if (binding.owner_user_id !== userId) throw new Error("Browser credential requires a valid account session binding");
    fields = FIELDS.map(key => binding[key]);
  }
  return `Bearer ${PREFIX}${Buffer.from(JSON.stringify([AUDIENCE, userId, fields])).toString("base64url")}`;
}

/** Decode `Authorization`. Throws when the text is not one this grammar could have issued. */
function decode(authorization) {
  const fail = () => new Error("无效浏览器账号凭据");
  if (typeof authorization !== "string" || !authorization.startsWith(`Bearer ${PREFIX}`)) throw fail();
  const body = authorization.slice(`Bearer ${PREFIX}`.length);
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) throw fail();
  let parsed, text;
  try {
    text = Buffer.from(body, "base64url").toString("utf8");
    parsed = JSON.parse(text);
  } catch { throw fail(); }
  // Decode leniently accepts a truncated or padded tail; the credential must be exactly what encode writes.
  if (Buffer.from(text, "utf8").toString("base64url") !== body) throw fail();
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== AUDIENCE) throw fail();
  const [, userId, fields] = parsed;
  if (typeof userId !== "string" || !userId || !Array.isArray(fields)) throw fail();
  if (fields.length === 0) return Object.freeze({ userId });
  if (fields.length !== FIELDS.length || fields.some(field => !TEXT(field))) throw fail();
  const binding = Object.freeze(Object.fromEntries(FIELDS.map((key, index) => [key, fields[index]])));
  if (binding.owner_user_id !== userId || !SESSION_ID.test(binding.product_session_id) || !SESSION_ID.test(binding.engine_session_id)) throw fail();
  return Object.freeze({ userId, binding });
}

module.exports = { BROWSER_CREDENTIAL_PREFIX: PREFIX, BROWSER_CREDENTIAL_AUDIENCE: AUDIENCE, encodeBrowserCredential: encode, browserCredentialPrincipal: decode };
