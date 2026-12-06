import { raiseError } from "../raiseError.js";
import { AiProviderOptions, AiProviderOptionsEntry, AiProviderRequest } from "../types.js";

/**
 * The headers the built-in providers put the API key in. `providerOptions`
 * refuses them: the key has one way in, the `apiKey` option. A key set here
 * would go out with every request of the Core, to whatever `baseUrl` that
 * request names — and in remote mode `baseUrl` is a `send` option, which the
 * client supplies.
 */
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key"]);

// RFC 9110 `token`: what a header field name may consist of.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") {
    const name = Object.getPrototypeOf(value)?.constructor?.name;
    return typeof name === "string" && name && name !== "Object" ? `a ${name} instance` : "an object";
  }
  return `a ${typeof value}`;
}

/**
 * Copy `value` as JSON data and freeze the copy. A key whose value is
 * `undefined` is left out, as everywhere in this package (`undefined` means
 * "absent"); anything else `JSON.stringify` would drop, reshape or throw on
 * is refused here with its path, so that what goes into the request body is
 * exactly what the caller wrote.
 */
function cloneJson(value: unknown, path: string, ancestors: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) raiseError(`${path} must be JSON data; got ${value}.`);
    return value;
  }
  const isArray = Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
  if (!isArray && !isPlainObject(value)) {
    raiseError(`${path} must be JSON data (a string, finite number, boolean, null, array or plain object); got ${describe(value)}.`);
  }
  const container = value as object;
  if (ancestors.has(container)) raiseError(`${path} is a circular reference.`);
  ancestors.add(container);
  try {
    if (isArray) {
      const source = value as unknown[];
      const copy: unknown[] = [];
      for (let i = 0; i < source.length; i++) {
        // A hole or an `undefined` element is not an absent key: JSON would
        // turn it into `null`, which is not what was written.
        if (source[i] === undefined) raiseError(`${path}[${i}] must be JSON data; got undefined.`);
        copy.push(cloneJson(source[i], `${path}[${i}]`, ancestors));
      }
      return Object.freeze(copy);
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(container)) {
      const item = (container as Record<string, unknown>)[key];
      if (item === undefined) continue;
      if (key === "__proto__") raiseError(`${path}: "__proto__" is not accepted as a key.`);
      copy[key] = cloneJson(item, `${path}.${key}`, ancestors);
    }
    return Object.freeze(copy);
  } finally {
    ancestors.delete(container);
  }
}

function normalizeHeaders(value: unknown, path: string): Record<string, string> {
  if (!isPlainObject(value)) raiseError(`${path} must be an object of header names and string values; got ${describe(value)}.`);
  const headers: Record<string, string> = {};
  for (const name of Object.keys(value)) {
    const item = value[name];
    if (item === undefined) continue;
    if (!HEADER_NAME.test(name)) raiseError(`${path}: ${JSON.stringify(name)} is not a valid header name.`);
    if (CREDENTIAL_HEADERS.has(name.toLowerCase())) {
      raiseError(`${path}: "${name}" carries the provider's API key and is not accepted here. Pass the key as the \`apiKey\` option.`);
    }
    if (typeof item !== "string") raiseError(`${path}.${name} must be a string; got ${describe(item)}.`);
    headers[name] = item;
  }
  return Object.freeze(headers);
}

/**
 * Validate a `providerOptions` value and return a frozen copy of it, or
 * `null` for `null` / `undefined` (no provider options).
 *
 * The copy is what `AiCore` keeps: changing the object that was passed in
 * afterwards changes nothing, and the value read back cannot be edited in
 * place. Throws on a shape that could not be sent as written.
 */
export function normalizeProviderOptions(value: unknown): AiProviderOptions | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) {
    raiseError(`providerOptions must be an object keyed by provider name ("anthropic", "openai", …), or null; got ${describe(value)}.`);
  }
  const result: AiProviderOptions = {};
  for (const provider of Object.keys(value)) {
    const entry = value[provider];
    if (entry === undefined) continue;
    const path = `providerOptions.${provider}`;
    if (provider === "__proto__") raiseError(`providerOptions: "__proto__" is not accepted as a key.`);
    if (!isPlainObject(entry)) raiseError(`${path} must be an object with \`body\` and / or \`headers\`; got ${describe(entry)}.`);
    const normalized: AiProviderOptionsEntry = {};
    for (const key of Object.keys(entry)) {
      const item = entry[key];
      if (key === "body") {
        if (item === undefined) continue;
        if (!isPlainObject(item)) raiseError(`${path}.body must be an object of request body fields; got ${describe(item)}.`);
        normalized.body = cloneJson(item, `${path}.body`, new Set()) as Record<string, unknown>;
      } else if (key === "headers") {
        if (item === undefined) continue;
        normalized.headers = normalizeHeaders(item, `${path}.headers`);
      } else {
        raiseError(`${path}.${key} is not a known key. An entry takes \`body\` and \`headers\`; the fields for the request body go inside \`body\`.`);
      }
    }
    result[provider] = Object.freeze(normalized);
  }
  return Object.freeze(result);
}

/**
 * Add `extra` underneath `built`: a key `built` does not have is added;
 * where both sides hold a plain object the two are merged the same way;
 * everywhere else the value in `built` stays. Nothing in `built` is ever
 * replaced, so nothing a provider derived from the `send` options can be
 * changed through `providerOptions`.
 */
function mergeUnder(built: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(extra)) {
    if (!Object.prototype.hasOwnProperty.call(built, key)) {
      built[key] = extra[key];
    } else if (isPlainObject(built[key]) && isPlainObject(extra[key])) {
      mergeUnder(built[key] as Record<string, unknown>, extra[key] as Record<string, unknown>);
    }
  }
  return built;
}

/**
 * Apply one provider's entry of `AiCore.providerOptions` to the request the
 * provider built. `entry` is a normalized (validated, frozen) entry.
 *
 * - `headers`: a header the provider did not send is added. Header names
 *   are compared without regard to case, so `content-type` does not replace
 *   the provider's `Content-Type`.
 * - `body`: merged underneath the provider's body (see `mergeUnder`).
 *
 * The provider's request always wins. That keeps the meaning of every
 * `send` option intact — `model`, `maxTokens`, `system`, `tools`,
 * `responseSchema`, the key — whatever `providerOptions` holds.
 */
export function applyProviderOptions(
  request: AiProviderRequest,
  entry: AiProviderOptionsEntry,
  provider: string,
): AiProviderRequest {
  let { headers, body } = request;
  if (entry.headers) {
    const taken = new Set(Object.keys(headers).map(name => name.toLowerCase()));
    const merged: Record<string, string> = { ...headers };
    for (const name of Object.keys(entry.headers)) {
      const lower = name.toLowerCase();
      if (taken.has(lower)) continue;
      taken.add(lower);
      merged[name] = entry.headers[name];
    }
    headers = merged;
  }
  if (entry.body) {
    let built: unknown;
    try {
      built = JSON.parse(body);
    } catch {
      built = undefined;
    }
    if (!isPlainObject(built)) {
      raiseError(`providerOptions.${provider}.body cannot be applied: the request body this provider built is not a JSON object.`);
    }
    body = JSON.stringify(mergeUnder(built, entry.body));
  }
  return { ...request, headers, body };
}
