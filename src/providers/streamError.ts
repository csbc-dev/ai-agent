import type { AiStreamChunkError } from "../types.js";

/**
 * Read the `error` object a provider sends inside a stream into
 * `AiStreamChunkError`.
 *
 * The three APIs agree on a string `message` and differ on what names the
 * kind of failure:
 *
 * - Anthropic: `{ "type": "overloaded_error", "message": "Overloaded" }`
 * - OpenAI:    `{ "message": "…", "type": "server_error", "code": null }`
 * - Gemini:    `{ "code": 503, "message": "…", "status": "UNAVAILABLE" }`
 *
 * so `type` is the first string among `type`, `status` and `code`. A payload
 * without a usable `message` (a bare string, another shape from a proxy) is
 * reported with its own text, so the failure is never dropped for being
 * oddly shaped. Never throws.
 */
export function toStreamChunkError(payload: unknown): AiStreamChunkError {
  if (typeof payload === "string" && payload) return { message: payload };
  if (typeof payload === "object" && payload !== null) {
    const source = payload as Record<string, unknown>;
    const kind = [source.type, source.status, source.code].find((v) => typeof v === "string" && v !== "");
    const type = typeof kind === "string" ? { type: kind } : {};
    if (typeof source.message === "string" && source.message) {
      return { ...type, message: source.message };
    }
    try {
      const text = JSON.stringify(payload);
      if (typeof text === "string") return { ...type, message: text };
    } catch {
      // Not JSON data; fall through to the generic message.
    }
    return { ...type, message: "The provider reported an error without a message." };
  }
  return { message: "The provider reported an error without a message." };
}
