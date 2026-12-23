// Shared response header allowlists, private bridge headers, and model alias sanitization.

/** Legacy public response header list kept exported for compatibility; pickSafeHeaders uses denylist passthrough. */
export const SAFE_RESPONSE_HEADERS = Object.freeze(["content-type", "cache-control", "retry-after"]);

/** Hop-by-hop and secret/internal request headers stripped on passthrough. */
export const DENIED_REQUEST_HEADERS = Object.freeze([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
  "content-type", "content-length", "content-encoding",
  "authorization", "cookie", "x-api-key", "x-user", "x-user-id",
  "user-agent", "x-omp-install-id", "x-omp-app",
]);

/** Hop-by-hop, framing, and secret/internal response headers stripped on passthrough. */
export const DENIED_RESPONSE_HEADERS = Object.freeze([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
  "content-length", "content-encoding",
  "authorization", "set-cookie", "x-api-key", "x-provider-account", "x-decoder",
]);

const DENIED_REQUEST_SET = new Set(DENIED_REQUEST_HEADERS);
const DENIED_RESPONSE_SET = new Set(DENIED_RESPONSE_HEADERS);

/** Internal bridge headers exchanged between zproxy components. */
export const PRIVATE_HEADERS = Object.freeze({
  DECODE: "x-zproxy-decode",
  PASSTHROUGH: "x-zproxy-passthrough",
  REFUSAL: "x-zproxy-refusal",
  PRIVATE_METADATA: "x-zproxy-private-metadata",
  PRIVATE_PROBE: "x-zproxy-private-probe",
  USER_ID: "x-zproxy-user-id",
  USER_NICKNAME: "x-zproxy-user-nickname",
  FORGE_SOCKET: "x-zproxy-forge-socket",
  FORGE_ID: "x-zproxy-forge-id",
  IPC_TOKEN: "x-zproxy-ipc-token",
});

/** Private response headers that must never cross the external boundary. */
export const PRIVATE_RESPONSE_HEADERS = Object.freeze([PRIVATE_HEADERS.REFUSAL]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_MODEL_ALIAS_BYTES = 128;

/** Restore the URL of a response that was rebuilt. Return the same response. */
export function preserveResponseUrl(response, url) {
  if (!response || typeof url !== "string" || url === "") return response;
  try {
    Object.defineProperty(response, "url", { value: url, configurable: true, enumerable: true });
  } catch {
    // A frozen response keeps its original URL.
  }
  return response;
}

/** Iterate [name, value] entries from a Headers, Response, tuple array, or plain object. */
function iterHeaderEntries(source) {
  if (!source) return [];
  const bag = source.headers && typeof source.headers.entries === "function" ? source.headers : source;
  if (typeof bag.entries === "function") return bag.entries();
  if (Array.isArray(bag)) return bag;
  if (typeof bag === "object") return Object.entries(bag);
  return [];
}

/**
 * Copy inbound request headers by denylist, stripping hop-by-hop, client auth, and x-zproxy-* headers.
 */
export function pickForwardedRequestHeaders(source, { stripAccept = false } = {}) {
  const out = {};
  for (const entry of iterHeaderEntries(source)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [name, value] = entry;
    if (typeof name !== "string" || value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    if (DENIED_REQUEST_SET.has(lower) || lower.startsWith("x-zproxy-")) continue;
    if (stripAccept && (lower === "accept" || lower === "accept-encoding")) continue;
    out[lower] = String(value);
  }
  return out;
}

/**
 * Copy response headers by denylist (stripping hop-by-hop, framing, secrets, and x-zproxy-*)
 * and apply any explicit `extra` entries.
 */
export function pickSafeHeaders(source, extra) {
  const headers = new Headers();
  for (const entry of iterHeaderEntries(source)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [name, value] = entry;
    if (typeof name !== "string" || value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    if (DENIED_RESPONSE_SET.has(lower) || lower.startsWith("x-zproxy-")) continue;
    headers.set(name, String(value));
  }
  if (extra instanceof Headers) {
    for (const [name, value] of extra.entries()) headers.set(name, value);
  } else if (Array.isArray(extra)) {
    for (const [name, value] of extra) {
      if (value !== undefined && value !== null) headers.set(name, String(value));
    }
  } else if (extra && typeof extra === "object") {
    for (const [name, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) headers.set(name, String(value));
    }
  }
  return headers;
}

/** True when a response carries the local binary decode-frame marker. */
export function isDecodeResponse(response) {
  return response?.headers?.get?.(PRIVATE_HEADERS.DECODE) === "1";
}

/** True when a response carries the remote passthrough marker. */
export function isPassthroughResponse(response) {
  return response?.headers?.get?.(PRIVATE_HEADERS.PASSTHROUGH) === "1";
}

/**
 * Strip PRIVATE_RESPONSE_HEADERS from a response before it leaves the routing boundary.
 * Returns the original response untouched when none are present.
 */
export function dropPrivateHeaders(response) {
  if (!response?.headers) return response;
  if (!PRIVATE_RESPONSE_HEADERS.some((name) => response.headers.has(name))) return response;
  const headers = new Headers(response.headers);
  for (const name of PRIVATE_RESPONSE_HEADERS) headers.delete(name);
  const next = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return preserveResponseUrl(next, response.url);
}

/**
 * Return `model` if it is a bounded, control-character-free public alias; otherwise `""`.
 */
export function sanitizeModelAlias(model) {
  if (typeof model !== "string") return "";
  if (Buffer.byteLength(model, "utf8") > MAX_MODEL_ALIAS_BYTES) return "";
  if (CONTROL_CHARS.test(model)) return "";
  return model;
}
