import { raiseError } from "../raiseError.js";
import { warnMalformedToolCall } from "../debug.js";
import {
  IWcBindable, IAiProvider, AiMessage, AiUsage, AiRequestOptions, AiTool, AiToolCall,
  AiContentPart, AiFinishReason, AiHttpError, AiSerializedError,
  AiProviderOptions, AiProviderRequest,
} from "../types.js";
import { assertKnownContentParts } from "../providers/contentHelpers.js";
import { SseParser, type SseEvent } from "../streaming/SseParser.js";
import { OpenAiProvider } from "../providers/OpenAiProvider.js";
import { AnthropicProvider } from "../providers/AnthropicProvider.js";
import { AzureOpenAiProvider } from "../providers/AzureOpenAiProvider.js";
import { GoogleProvider } from "../providers/GoogleProvider.js";
import { getRegisteredTool, AiToolHandler } from "../toolRegistry.js";
import { narrowError, UNSTRINGIFIABLE_THROWN_VALUE } from "../narrowError.js";
import { cloneMessage } from "./cloneMessage.js";
import { validateMessages } from "./validateMessages.js";
import { normalizeProviderOptions, applyProviderOptions } from "./providerOptions.js";

/**
 * Normalize the HTTP `Retry-After` header to seconds.
 * Accepts either a delta-seconds value ("120") or an HTTP-date
 * ("Wed, 21 Oct 2015 07:28:00 GMT"). Returns `undefined` for missing,
 * unparseable, or past-dated values so consumers can treat absence uniformly.
 */
function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Delta-seconds form is a non-negative integer per RFC 9110.
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  const delta = Math.ceil((date - Date.now()) / 1000);
  return delta > 0 ? delta : undefined;
}

function resolveProvider(name: string): IAiProvider {
  switch (name) {
    case "openai": return new OpenAiProvider();
    case "anthropic": return new AnthropicProvider();
    case "azure-openai": return new AzureOpenAiProvider();
    case "google": return new GoogleProvider();
    default: raiseError(`Unknown provider: "${name}". Use "openai", "anthropic", "azure-openai", or "google".`);
  }
}

const DEFAULT_MAX_TOOL_ROUNDTRIPS = 10;

interface TurnResult {
  content: string;
  toolCalls?: AiToolCall[];
  usage?: AiUsage;
  finishReason?: AiFinishReason;
}

/**
 * What one `send()` carries through its provider calls: its abort signal,
 * and the provider and provider options it started with.
 */
interface SendCall {
  signal: AbortSignal;
  provider: IAiProvider;
  providerOptions: AiProviderOptions | null;
}

/**
 * Snapshot an arbitrary `Error` into the JSON-safe `AiSerializedError` shape
 * that `AiCore.error` holds: its `name` and `message`, and nothing else.
 *
 * Why a plain object rather than an `Error` (subclass) with `toJSON`:
 * `@wc-bindable/remote` >= 0.10 validates every property value as a strict
 * `JsonValue` (SPEC-extensions.md § Design invariants, invariant 3) and never
 * calls `toJSON`. A value whose prototype is not `Object.prototype` is
 * rejected, so an `Error` here would make RemoteShellProxy drop every
 * `ai-agent:error` update and list `error` in `sync.getterFailures` — the
 * remote client's `error` would stay `null` for network failures,
 * `maxToolRoundtrips` exhaustion, unparseable responses, provider
 * `buildRequest` throws, …. Note that `sync` reads `core.error` directly
 * (not through a declaration getter), so the stored value itself must be
 * JSON-safe, not just the event detail.
 *
 * `stack` is deliberately not carried. `error` is what `RemoteShellProxy`
 * sends to the browser, an untrusted boundary, and SPEC-extensions.md
 * § Error envelope ("Security note on `stack` and `cause`") says producers
 * SHOULD omit `stack` there by default: a server-side trace exposes internal
 * paths and the dependency layout to every bound client. The stack stays
 * in-process on `originalError`; `<ai-agent>` takes it from there for a Core
 * in the same page (see `inProcessErrorStack`).
 *
 * The snapshot is frozen so a consumer holding `core.error` (or an event
 * detail) cannot rewrite the Core's state, and so `<ai-agent>` can memoize
 * the `Error` it revives from it by identity. The caller-owned source error is
 * never mutated. Non-string `name` / `message` are coerced so the snapshot is
 * always a valid JsonValue, and the fields are read defensively — `_setError`
 * runs in the `catch` that also resets `loading`, so it must not throw.
 */
function serializeError(source: Error): AiSerializedError {
  let name = "Error";
  let message: string;
  try {
    const raw = source.name;
    if (typeof raw === "string") name = raw;
  } catch {
    // An unreadable `name` (a throwing getter): keep "Error".
  }
  try {
    const raw = source.message;
    message = typeof raw === "string" ? raw : String(raw);
  } catch {
    message = UNSTRINGIFIABLE_THROWN_VALUE;
  }
  return Object.freeze({ name, message });
}

/**
 * Every `AiSerializedError` snapshot an `AiCore` in this JS realm has stored,
 * mapped to the `Error` it was taken from (that Core's `originalError` when
 * the snapshot was stored). The link lives here rather than on the snapshot,
 * which is what `RemoteShellProxy` sends; a snapshot decoded from the wire is
 * a new object and is never found.
 */
const snapshotSources = new WeakMap<object, Error>();

/**
 * The `stack` of the exception behind `snapshot`, when `snapshot` is an
 * `AiSerializedError` that an `AiCore` in this JS realm stored; `undefined`
 * for any other value (a snapshot decoded from the wire, an `AiHttpError`,
 * …) or when that exception has no string `stack`.
 *
 * Internal (not exported from the package): `<ai-agent>` uses it so the
 * `Error` it revives from a local Core's snapshot keeps the stack of the
 * failure, which happened in the same page. A remote element revives the
 * server Core's snapshot without one — the server's stack never leaves the
 * server.
 */
export function inProcessErrorStack(snapshot: object): string | undefined {
  const source = snapshotSources.get(snapshot);
  if (source === undefined) return undefined;
  try {
    const { stack } = source;
    return typeof stack === "string" ? stack : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the `Error` that `AiCore.originalError` holds next to the JSON-safe
 * `error`. `source` is the value `_setError` received; `narrowed` is what
 * `narrowError` made of it — the value the wire projection (`serializeError`,
 * or the `AiHttpError` projection itself) is taken from. The result is always
 * an `Error` (or `null`), so the getter's type describes what it holds:
 *
 * - `null` → `null`.
 * - An `Error` → that instance. `narrowError` returns a thrown `Error` as-is,
 *   class / `stack` / `cause` / extra fields intact, and builds a new `Error`
 *   for a thrown value that is neither an `Error` nor HTTP-shaped (the
 *   `name` / `message` of an object with a string `message`, otherwise the
 *   value's string form; no `cause`). Either way it is the object `error` is
 *   the snapshot of, so `name` / `message` agree with `error`, and its
 *   `stack` is the one `error` leaves out.
 * - An `AiHttpError` → a new `Error` named `"AiHttpError"` with the message
 *   `HTTP <status> <statusText>` (`HTTP <status>` when `statusText` is
 *   empty), whose `cause` is the original value: the failed response's fields
 *   as the Core read them in `_fetchTurn`, or the `Response` / HTTP-error
 *   class instance / plain object that was thrown, with everything the
 *   JSON-safe projection drops (headers, url, extra fields).
 *
 * The result never crosses the wire (`originalError` is not declared in
 * `wcBindable`), so unlike `error` it is neither copied nor frozen and may
 * hold non-JSON values.
 */
function toOriginalError(source: unknown, narrowed: AiHttpError | Error | null): Error | null {
  if (narrowed === null || narrowed instanceof Error) return narrowed;
  const error = new Error(httpErrorMessage(narrowed));
  error.name = "AiHttpError";
  // `lib` is ES2020, which has no `ErrorOptions`; define `cause` the way the
  // ES2022 `Error(message, { cause })` constructor does — an own,
  // non-enumerable, writable, configurable property.
  Object.defineProperty(error, "cause", { value: source, writable: true, enumerable: false, configurable: true });
  return error;
}

/** `HTTP <status> <statusText>`, or `HTTP <status>` when `statusText` is empty. */
function httpErrorMessage(error: AiHttpError): string {
  return `HTTP ${error.status}${error.statusText ? ` ${error.statusText}` : ""}`;
}

/**
 * The text a failed tool call reports: the `error` of the tool message
 * `{ "error": <text> }` the model receives, and of the
 * `ai-agent:tool-call-completed` detail. It follows `narrowError`, the rule
 * `error` / `originalError` apply to a value thrown out of `send()` itself,
 * so a thrown value reads the same in both places:
 *
 * - an `Error` → its `message` (a non-string one is coerced as in
 *   `serializeError`; one that cannot be read gives
 *   `UNSTRINGIFIABLE_THROWN_VALUE`);
 * - an HTTP-shaped object (finite numeric `status` plus `statusText`, e.g. a
 *   thrown `Response`) → `HTTP <status> <statusText>`, the message of the
 *   `originalError` the Core builds for it;
 * - any other object with a string `message` (a plain `{ code, message }`) →
 *   that `message`, instead of `"[object Object]"`;
 * - anything else → `String(value)`, or `UNSTRINGIFIABLE_THROWN_VALUE` when
 *   that throws. `null` / `undefined`, which `narrowError` maps to "no
 *   error", give `"null"` / `"undefined"`: the tool call still failed.
 *
 * Never throws. It runs in the tool call's `catch`; an exception there would
 * reject the round's `Promise.all`, so the failure would end `send()` on
 * `error` instead of reaching the model as the tool's answer.
 */
function toolFailureMessage(thrown: unknown): string {
  const narrowed = narrowError(thrown);
  if (narrowed === null) return String(thrown);
  if (narrowed instanceof Error) return serializeError(narrowed).message;
  return httpErrorMessage(narrowed);
}

/**
 * Whether a value caught by `_doSend` is the `AbortError` of a cancelled
 * request. Never throws: `instanceof` itself throws for some thrown values
 * (a revoked `Proxy`), and this check runs before the `catch` resets
 * `loading` / `streaming`.
 */
function isAbortError(e: unknown): boolean {
  try {
    return e instanceof Error && e.name === "AbortError";
  } catch {
    return false;
  }
}

/**
 * The `AbortError` an aborted `send()` unwinds with — the name `fetch` gives
 * its own, so `_doSend`'s catch treats both alike.
 */
function abortError(): Error {
  const error = new Error("The send() was aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * `promise`, unless `signal` aborts first: then an `AbortError`, at once and
 * whatever `promise` does later.
 *
 * `_doSend` awaits everything through this, so abort() ends a send()
 * without depending on the awaited thing to notice the abort: a tool handler
 * takes no signal at all, and a `fetch` replacement or a response body may
 * not honor the one it is given. The abort listener is removed when
 * `promise` settles, so a long stream does not pile them up on the signal.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      // Still observe `promise`: its rejection must not go unhandled.
      promise.catch(() => {});
      reject(abortError());
      return;
    }
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * The failure of a stream the provider answered with HTTP 200: an error it
 * reported inside the stream, or a stream that closed before the answer
 * ended. Named `AiStreamError` so a consumer can tell it from a network
 * failure by `error.name`.
 */
function streamError(message: string): Error {
  const error = new Error(`[@csbc-dev/ai-agent] ${message}`);
  error.name = "AiStreamError";
  return error;
}

type AiCoreError = AiHttpError | AiSerializedError | null;

/**
 * How many times each Core has reported `error`: every `_setError` call, the
 * `null` at the start of a `send()` included.
 */
const errorReports = new WeakMap<object, number>();

/**
 * The number of times `core` has reported `error` so far.
 *
 * Internal (not exported from the package): a local `<ai-agent>` keeps
 * errors of its own next to the Core's (a refused `provider`, a `send()` that
 * `trigger` saw rejected). The Core dispatches `ai-agent:error` on the
 * element directly, so the element gets no callback in which to drop its own
 * error when the Core reports a newer one. It compares this count instead:
 * its own error is what `el.error` shows until the count moves. The count
 * moves before the event is dispatched, so every listener of that event
 * already reads the reported value from `el.error`.
 */
export function errorReportCount(core: object): number {
  return errorReports.get(core) ?? 0;
}

// Accumulator for streamed tool call fragments keyed by provider-reported index.
interface ToolCallAccumulator {
  id: string | undefined;
  name: string | undefined;
  arguments: string;
}

/**
 * Headless AI inference core.
 * Manages conversation history, streaming, rAF-batched content updates, and
 * the tool-use loop (auto-execute tool handlers between assistant turns until
 * the model stops requesting tools or maxToolRoundtrips is reached).
 */
export class AiCore extends EventTarget {
  static wcBindable: IWcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      { name: "content", event: "ai-agent:content-changed" },
      { name: "messages", event: "ai-agent:messages-changed" },
      { name: "usage", event: "ai-agent:usage-changed" },
      { name: "finishReason", event: "ai-agent:finish-reason-changed" },
      { name: "loading", event: "ai-agent:loading-changed" },
      { name: "streaming", event: "ai-agent:streaming-changed" },
      { name: "error", event: "ai-agent:error" },
    ],
    inputs: [
      { name: "provider" },
      { name: "messages" },
    ],
    commands: [
      { name: "send", async: true },
      { name: "abort" },
    ],
  };

  private _target: EventTarget;
  private _content: string = "";
  private _messages: AiMessage[] = [];
  private _usage: AiUsage | null = null;
  private _finishReason: AiFinishReason | null = null;
  private _loading: boolean = false;
  private _streaming: boolean = false;
  private _error: AiCoreError = null;
  /**
   * The exception behind `_error`, as an `Error` (see `toOriginalError`).
   * In-process only; see `originalError`.
   */
  private _errorSource: Error | null = null;
  private _provider: IAiProvider | null = null;
  /** Normalized (validated, frozen) copy; see `providerOptions`. */
  private _providerOptions: AiProviderOptions | null = null;
  private _abortController: AbortController | null = null;
  /**
   * Takes the messages of the `send()` in flight out of the history (its
   * `rollback`). `abort()` calls it, so the history is clean as soon as
   * `abort()` returns — a new `send()` builds its request in that same
   * synchronous stretch, long before the aborted call's own `catch` runs.
   */
  private _rollbackInFlight: (() => void) | null = null;
  private _flushScheduled: boolean = false;
  // Holds either a requestAnimationFrame handle or a setTimeout handle from the
  // non-browser fallback in `_scheduleFlush`. `null` means "no pending flush".
  private _rafId: ReturnType<typeof requestAnimationFrame> | ReturnType<typeof setTimeout> | null = null;
  // Instance-scoped tool handler registry. Takes precedence over the process-
  // wide registry so authenticated deployments can bind handlers to a specific
  // user/connection via `createCores` without the per-connection closures
  // clobbering each other's `registerTool("same_name", ...)` calls.
  private _toolHandlers: Map<string, AiToolHandler> = new Map();

  constructor(target?: EventTarget) {
    super();
    this._target = target ?? this;
  }

  get content(): string { return this._content; }
  get usage(): AiUsage | null { return this._usage; }
  /**
   * Why the answer of the last completed `send()` ended — the
   * `finishReason` of the assistant message that `send()` returned
   * (`"length"` for an answer cut off at the token limit, `"safety"` for a
   * refusal, …). `null` before the first answer, while a `send()` is
   * running (it is reset at the start, and the intermediate turns of a
   * tool-use loop are not reported here), after a `send()` that was aborted
   * or failed, and when the provider reported no reason.
   */
  get finishReason(): AiFinishReason | null { return this._finishReason; }
  get loading(): boolean { return this._loading; }
  get streaming(): boolean { return this._streaming; }
  get error(): AiCoreError { return this._error; }

  /**
   * The exception behind `error`, as the Core caught it — for server-side
   * logging and monitoring. For a thrown `Error` (a network failure, a
   * provider `buildRequest` throw, `maxToolRoundtrips` exceeded, …) it is
   * that instance, with its class, `stack`, `cause` and any extra fields
   * intact. For an HTTP failure it is an `Error` named `"AiHttpError"`
   * (message `HTTP <status> <statusText>`) whose `cause` is the original
   * value — the failed response's fields, or the `Response` / HTTP-error
   * object that was thrown. For any other thrown value it is the `Error` the
   * Core stored in its place (same `name` / `message` as `error`). See
   * `toOriginalError`. `null` exactly when `error` is `null`.
   *
   * It is also the only place the failure's `stack` is kept: `error` leaves
   * it out, because `error` is what reaches the browser.
   *
   * It is set before the Core dispatches `ai-agent:error`, so a listener on
   * the Core (or on the `target` it was constructed with) can read it:
   *
   * ```ts
   * core.addEventListener("ai-agent:error", () => {
   *   if (core.originalError) log.error(core.originalError);
   * });
   * ```
   *
   * This is what a remote setup needs: a failed `send()` resolves to `null`
   * through `RemoteShellProxy` and the failure reaches the client only as
   * the JSON-safe `error`, so server code otherwise sees the exception
   * nowhere. Only failures the Core records on `error` appear here: a
   * validation rejection (`raiseError` before the request starts) leaves
   * `error` — and this — untouched, and an abort records neither.
   *
   * Deliberately NOT a declared `wcBindable` property: `RemoteShellProxy`
   * reads, forwards and accepts only what the declaration names, so this
   * value never reaches a `sync`, an `update` or a command (`cmd
   * originalError` is refused with `WC_BINDABLE_UNDECLARED_COMMAND`), and
   * the declaration fingerprint is unchanged. Returned as-is, not copied — it
   * is the exception object itself.
   */
  get originalError(): Error | null { return this._errorSource; }

  get messages(): AiMessage[] {
    return this._messages.map(cloneMessage);
  }

  set messages(value: AiMessage[]) {
    validateMessages(value);
    const next = value.map(cloneMessage);
    // Replacing the history ends a send() in flight, as a new send() does.
    // Left running, it would add its answer to a history it was not asked
    // about (`messages = []` then ends as `[assistant]`), and it could no
    // longer take its own messages back out: the rollback finds them by
    // identity, and the copies stored here are other objects. The aborted
    // send() resolves to null and adds nothing. A refused value (the
    // validation above) aborts nothing.
    this._abortController?.abort();
    this._messages = next;
    this._emitMessages();
  }

  /**
   * Register a tool handler scoped to this Core instance. Resolution order at
   * tool-call time: per-call `tool.handler` → this instance registry → the
   * process-wide registry (see `registerTool` in index). Use the instance
   * registry for per-user / per-connection authorization so concurrent
   * connections in `createAuthenticatedWSS.createCores` do not overwrite each
   * other's handlers.
   */
  registerTool(name: string, handler: AiToolHandler): void {
    if (!name) raiseError("registerTool: name is required.");
    if (typeof handler !== "function") raiseError("registerTool: handler must be a function.");
    this._toolHandlers.set(name, handler);
  }

  unregisterTool(name: string): boolean {
    return this._toolHandlers.delete(name);
  }

  getRegisteredTool(name: string): AiToolHandler | undefined {
    return this._toolHandlers.get(name);
  }

  get provider(): IAiProvider | null { return this._provider; }

  set provider(value: IAiProvider | string | null) {
    if (typeof value === "string") {
      this._provider = resolveProvider(value);
    } else {
      this._provider = value;
    }
  }

  /**
   * Provider-specific request fields that this package has no option for
   * (Anthropic `thinking` / `output_config.effort`, an `anthropic-beta`
   * header, OpenAI `reasoning_effort`, a header a gateway asks for, …),
   * keyed by provider name:
   *
   * ```ts
   * core.providerOptions = {
   *   anthropic: { body: { output_config: { effort: "low" } } },
   *   openai: { body: { reasoning_effort: "low" } },
   * };
   * ```
   *
   * Only the entry named like the current provider (`provider.name`) is
   * used, on every provider request of a `send()` (each round of a tool
   * loop). It is added underneath the request the provider built: a body
   * field or header the provider set is never replaced, nested objects are
   * merged the same way (`output_config.effort` next to the
   * `output_config.format` of a `responseSchema`). So it adds; it cannot
   * change `model`, `messages`, `max_tokens`, the tools, the key or
   * anything else derived from the `send` options, and it does not pin a
   * value either: a field that has an option (`temperature`, `system`, …)
   * is decided by that option whenever the caller passes it.
   *
   * The setter validates the value and keeps a frozen copy (`null` /
   * `undefined` clear it); it throws on a value that is not JSON data, on
   * an unknown key inside an entry and on a header that carries the API key
   * (`Authorization`, `x-api-key`, `api-key`, `x-goog-api-key` — the key
   * goes in the `apiKey` option).
   *
   * Deliberately NOT a `send` option and NOT declared in `wcBindable`, like
   * `originalError`. `send` options arrive from the client in remote mode,
   * and what is declared can be `set` by it; this can be neither, so a page
   * has no path to the provider request beyond the options. The server sets
   * it on the Core it creates. A header set here still goes to whatever
   * `baseUrl` the request names, so a server that puts a secret in one must
   * pin `baseUrl`, as it must when it injects the key.
   */
  get providerOptions(): AiProviderOptions | null { return this._providerOptions; }

  set providerOptions(value: AiProviderOptions | null | undefined) {
    this._providerOptions = normalizeProviderOptions(value);
  }

  /** `request`, built by `provider`, with that provider's entry of `all` added. */
  private _withProviderOptions(
    request: AiProviderRequest,
    provider: IAiProvider,
    all: AiProviderOptions | null,
  ): AiProviderRequest {
    const name = provider.name;
    if (all === null || typeof name !== "string") return request;
    if (!Object.prototype.hasOwnProperty.call(all, name)) return request;
    return applyProviderOptions(request, all[name], name);
  }

  // --- State setters (dispatch events) ---

  private _setContent(content: string): void {
    this._content = content;
    this._target.dispatchEvent(new CustomEvent("ai-agent:content-changed", {
      detail: content,
      bubbles: true,
    }));
  }

  private _emitMessages(): void {
    // `this.messages` deep-clones every entry on each access. Combined with
    // per-turn calls during the tool-use loop this is O(N×M) where N = history
    // length and M = number of emissions per send(). For typical conversations
    // (≤ ~hundreds of messages, single-digit roundtrips) the cost is
    // negligible; long histories with many tool roundtrips will pay it
    // visibly. A future optimization could share an immutable snapshot
    // across listeners, but the public contract requires that the detail
    // be safe for external mutation.
    this._target.dispatchEvent(new CustomEvent("ai-agent:messages-changed", {
      detail: this.messages,
      bubbles: true,
    }));
  }

  private _setUsage(usage: AiUsage | null): void {
    this._usage = usage;
    this._target.dispatchEvent(new CustomEvent("ai-agent:usage-changed", {
      detail: usage,
      bubbles: true,
    }));
  }

  private _setFinishReason(finishReason: AiFinishReason | null): void {
    this._finishReason = finishReason;
    this._target.dispatchEvent(new CustomEvent("ai-agent:finish-reason-changed", {
      detail: finishReason,
      bubbles: true,
    }));
  }

  private _setLoading(loading: boolean): void {
    this._loading = loading;
    this._target.dispatchEvent(new CustomEvent("ai-agent:loading-changed", {
      detail: loading,
      bubbles: true,
    }));
  }

  private _setStreaming(streaming: boolean): void {
    this._streaming = streaming;
    this._target.dispatchEvent(new CustomEvent("ai-agent:streaming-changed", {
      detail: streaming,
      bubbles: true,
    }));
  }

  private _setError(error: unknown): void {
    // Narrow first via the shared helper so Core and Shell classify thrown
    // values identically (null / AiHttpError / Error), then layer the Core's
    // own concern on top: an `Error` is stored as a frozen JSON-safe
    // `AiSerializedError` snapshot so both the `sync` read of `core.error`
    // and the `update` built from this event's detail pass
    // @wc-bindable/remote's JsonValue gate (see serializeError).
    const narrowed = narrowError(error);
    let stored: AiCoreError;
    if (narrowed instanceof Error) {
      const snapshot = serializeError(narrowed);
      // In-process only (see inProcessErrorStack): lets a local <ai-agent>
      // revive the snapshot with the stack it deliberately leaves out.
      snapshotSources.set(snapshot, narrowed);
      stored = snapshot;
    } else {
      // null, or an AiHttpError that narrowError has already projected onto
      // a fresh plain JsonValue object — never the thrown value itself, which
      // may be a `Response` / class instance / object with `undefined` keys.
      stored = narrowed;
    }
    this._error = stored;
    // The exception itself stays in-process (`originalError`, never on the
    // wire). Set before the dispatch so an `ai-agent:error` listener can
    // already read it, and cleared together with `error`.
    this._errorSource = toOriginalError(error, narrowed);
    // Counted before the dispatch; see errorReportCount.
    errorReports.set(this, errorReportCount(this) + 1);
    this._target.dispatchEvent(new CustomEvent("ai-agent:error", {
      detail: this._error,
      bubbles: true,
    }));
  }

  // --- rAF batching ---

  // Track whether the last scheduled flush used setTimeout (visibility fallback)
  // or requestAnimationFrame, so _cancelFlush calls the matching cancel API.
  // rAF / setTimeout ids are not interchangeable across cancel functions.
  private _flushUsedTimeout: boolean = false;

  private _scheduleFlush(): void {
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    // Browsers throttle requestAnimationFrame to ~1Hz (or stop it entirely)
    // when the tab is in the background, which would freeze streaming
    // content updates. Fall back to setTimeout when document.hidden so a
    // background tab still gets ~60ms-cadence updates instead of pausing.
    // Non-browser runtimes (no document, no rAF) also land on setTimeout.
    const useTimeout = typeof globalThis.requestAnimationFrame !== "function" ||
      (typeof document !== "undefined" && document.hidden === true);
    this._flushUsedTimeout = useTimeout;
    const cb = () => {
      this._flushScheduled = false;
      this._rafId = null;
      this._setContent(this._content);
    };
    this._rafId = useTimeout
      ? setTimeout(cb, 16)
      : globalThis.requestAnimationFrame(cb);
  }

  private _cancelFlush(): void {
    if (this._rafId !== null) {
      if (this._flushUsedTimeout) {
        clearTimeout(this._rafId as ReturnType<typeof setTimeout>);
      } else {
        // cancelAnimationFrame is paired with the rAF that produced this id;
        // the fallback to clearTimeout would be wrong here (different id space).
        const cancel = globalThis.cancelAnimationFrame;
        if (typeof cancel === "function") cancel(this._rafId as number);
      }
      this._rafId = null;
      this._flushScheduled = false;
    }
  }

  /**
   * Dispatches the `content` a pending flush would have dispatched, now. An
   * aborted or failed send() keeps the partial text in `content`; without
   * this the deltas since the last frame would never get an event, and a
   * binding would show an older text than the property holds.
   */
  private _flushContentNow(): void {
    if (!this._flushScheduled) return;
    this._cancelFlush();
    this._setContent(this._content);
  }

  // --- Public API ---

  abort(): void {
    if (this._abortController) {
      this._abortController.abort();
      // Keep the reference until _doSend finally clears it under the isCurrent guard.
      //
      // The aborted send() takes its messages out of the history in its own
      // `catch`, which runs later. Take them out here already: `messages`
      // must be clean when abort() returns, because a new send() (which
      // calls abort() first) reads the history for its request before
      // anything asynchronous can run. The later rollback finds nothing.
      this._rollbackInFlight?.();
    }
  }

  send(prompt: string | AiContentPart[], options: AiRequestOptions): Promise<string | null> {
    if (prompt === undefined || prompt === null) raiseError("prompt is required.");
    if (typeof prompt === "string") {
      if (!prompt) raiseError("prompt is required.");
    } else if (Array.isArray(prompt)) {
      if (prompt.length === 0) raiseError("prompt is required; content parts array is empty.");
      assertKnownContentParts(prompt);
    } else {
      raiseError("prompt must be a string or an AiContentPart[] array.");
    }
    if (!this._provider) raiseError("provider is required. Set provider before calling send().");
    if (!options.model) raiseError("model is required. See @csbc-dev/ai-agent README §Supported Providers for each provider's model catalog (no default is shipped because model identifiers drift faster than library releases).");
    if (options.temperature !== undefined && !Number.isFinite(options.temperature)) {
      raiseError(`temperature must be a finite number, got ${options.temperature}.`);
    }
    if (options.maxTokens !== undefined && (!Number.isInteger(options.maxTokens) || options.maxTokens <= 0)) {
      raiseError(`maxTokens must be a positive integer, got ${options.maxTokens}.`);
    }
    if (options.maxToolRoundtrips !== undefined && (!Number.isInteger(options.maxToolRoundtrips) || options.maxToolRoundtrips < 0)) {
      raiseError(`maxToolRoundtrips must be a non-negative integer, got ${options.maxToolRoundtrips}.`);
    }
    if (options.responseSchema !== undefined) {
      if (typeof options.responseSchema !== "object" || options.responseSchema === null || Array.isArray(options.responseSchema)) {
        raiseError("responseSchema must be a JSON Schema object.");
      }
      if (options.tools && options.tools.length > 0) {
        raiseError("responseSchema and tools cannot both be set on the same send() call. Structured output and tool use are mutually exclusive in this API.");
      }
    }
    if (
      options.streamOptions !== undefined &&
      options.streamOptions !== "auto" &&
      options.streamOptions !== "always" &&
      options.streamOptions !== "never"
    ) {
      raiseError(`streamOptions must be "auto", "always", or "never"; got ${JSON.stringify(options.streamOptions)}.`);
    }
    return this._doSend(prompt, options);
  }

  // --- Internal ---

  private async _doSend(prompt: string | AiContentPart[], options: AiRequestOptions): Promise<string | null> {
    // Ends the send() in flight and takes its messages out of the history
    // (see abort()), so the request built below holds this prompt only.
    this.abort();
    const abortController = new AbortController();
    this._abortController = abortController;
    const { signal } = abortController;
    // False once a newer send() has taken over. An abort() alone leaves it
    // true: this call then still owns `loading` / `streaming` and resets them.
    const isCurrent = () => this._abortController === abortController;
    // Checked after every await. A send() whose signal is aborted adds
    // nothing more and reports nothing: it unwinds through the catch below,
    // whatever the awaited call returned. Without the check, an answer that
    // was already read when abort() ran would still be stored — next to a
    // user message abort() has already taken out.
    const throwIfAborted = (): void => {
      if (signal.aborted) throw abortError();
    };
    // The provider and its options as they are now. A change made while this
    // send() runs applies from the next send(): the answer to a request is
    // read by the provider that built it, and every round of a tool loop
    // gets the same extra fields.
    const sendCall: SendCall = {
      signal,
      provider: this._provider!,
      providerOptions: this._providerOptions,
    };

    this._setLoading(true);
    this._setStreaming(false);
    this._setError(null);
    this._setUsage(null);
    // Reset with usage: until this send() completes there is no answer whose
    // ending it could describe. An abort or a failure leaves it at null,
    // because the history is rolled back and nothing was answered.
    this._setFinishReason(null);

    // Track messages pushed by *this* invocation so concurrent sends rolling back
    // don't touch each other's history. Incoming messages are deep-copied so
    // later mutation of the caller's prompt/tool-result objects (notably the
    // `AiContentPart[]` array handed to send()) cannot silently rewrite
    // internal history without firing a messages-changed event.
    const pushedMessages: AiMessage[] = [];
    const pushMessage = (m: AiMessage) => {
      const cloned = cloneMessage(m);
      this._messages.push(cloned);
      pushedMessages.push(cloned);
      this._emitMessages();
    };
    const rollback = () => {
      let mutated = false;
      for (const m of pushedMessages) {
        const idx = this._messages.indexOf(m);
        if (idx !== -1) {
          this._messages.splice(idx, 1);
          mutated = true;
        }
      }
      if (mutated) this._emitMessages();
    };
    this._rollbackInFlight = rollback;

    pushMessage({ role: "user", content: prompt });

    const maxRoundtrips = options.maxToolRoundtrips ?? DEFAULT_MAX_TOOL_ROUNDTRIPS;
    // `maxToolRoundtrips: 0` is documented as "disables tool use even if
    // tools is set". Honor that by stripping `tools` / `toolChoice` from the
    // provider request: the model never sees the tool catalog, cannot emit
    // tool calls, and send() returns a plain assistant response instead of
    // rolling back with a "roundtrips exceeded" error. Callers who want the
    // model to see tools but refuse to execute them should use
    // `toolChoice: "none"` explicitly.
    const effectiveOptions: AiRequestOptions = maxRoundtrips === 0
      ? { ...options, tools: undefined, toolChoice: undefined }
      : options;
    // A forced choice (`toolChoice: { name }`) holds for the first request of
    // this send() only. Repeated once the tool's result is in the history, it
    // leaves the model no way to answer: it has to call the same tool again on
    // every round, until `maxToolRoundtrips` aborts the loop and the history is
    // rolled back (issue #28). From the second request on the choice is left
    // out, which is the provider's default ("auto"): the model reads the result
    // and answers, or asks for another tool. "auto" and "none" are not forced
    // choices and are sent on every request.
    const followUpOptions: AiRequestOptions =
      typeof effectiveOptions.toolChoice === "object" && effectiveOptions.toolChoice !== null
        ? { ...effectiveOptions, toolChoice: undefined }
        : effectiveOptions;
    const tools = effectiveOptions.tools ?? [];
    const toolsByName = new Map<string, AiTool>(tools.map(t => [t.name, t]));

    let aggregateUsage: AiUsage | null = null;
    let roundtrips = 0;
    let lastAssistantContent = "";

    try {
      while (true) {
        // Build the message list sent to the provider: optional system prompt
        // plus the current working history (user prompt on turn 1, plus any
        // tool-result messages pushed from prior turns).
        const apiMessages: AiMessage[] = [];
        if (options.system) {
          apiMessages.push({ role: "system", content: options.system });
        }
        apiMessages.push(...this._messages);

        // Reset per-turn content so streaming deltas refer to the current turn only.
        this._cancelFlush();
        this._content = "";
        this._setContent("");

        // `roundtrips` is 0 until the first tool-use turn has been answered.
        const turn = await this._fetchTurn(
          apiMessages,
          roundtrips === 0 ? effectiveOptions : followUpOptions,
          sendCall,
        );
        throwIfAborted();
        if (turn === null) {
          // HTTP error; _fetchTurn has set the error state.
          rollback();
          this._setStreaming(false);
          this._setLoading(false);
          return null;
        }

        if (turn.usage) {
          aggregateUsage = this._accumulateUsage(aggregateUsage, turn.usage);
          this._setUsage(aggregateUsage);
        }

        // Defensive against a provider that returns tool_calls despite
        // having no tool catalog in the request (maxToolRoundtrips === 0
        // strips tools/toolChoice above). In that case the user explicitly
        // opted out of tool use, so we drop the bogus tool_calls and treat
        // the turn as terminal instead of throwing "roundtrips exceeded".
        const hasToolCalls = !!(turn.toolCalls && turn.toolCalls.length > 0);
        const treatAsTerminal = !hasToolCalls || maxRoundtrips === 0;

        const assistantMessage: AiMessage = { role: "assistant", content: turn.content };
        if (hasToolCalls && !treatAsTerminal) {
          assistantMessage.toolCalls = turn.toolCalls;
        }
        // Preserve the provider's finish reason on the stored assistant turn
        // so consumers can branch UI on it (e.g. "safety" → refusal banner).
        // Intermediate tool-use turns in the loop also get theirs recorded,
        // which lets history readers distinguish a tool-use continuation from
        // a terminal assistant turn without re-consulting `toolCalls`.
        if (turn.finishReason !== undefined) {
          assistantMessage.finishReason = turn.finishReason;
        }
        pushMessage(assistantMessage);
        lastAssistantContent = turn.content;

        if (treatAsTerminal) {
          // Either model did not request more tools, or tool use is disabled
          // for this call (maxToolRoundtrips === 0) and we are ignoring any
          // tool_calls the provider returned out of contract.
          //
          // Publish why this answer ended before `loading` falls, so a
          // consumer reacting to `loading === false` already reads it. It is
          // the same value as the stored message's `finishReason`; a provider
          // that reported none leaves it at null.
          this._setFinishReason(turn.finishReason ?? null);
          this._setLoading(false);
          return lastAssistantContent;
        }

        roundtrips++;
        if (roundtrips > maxRoundtrips) {
          throw new Error(
            `[@csbc-dev/ai-agent] maxToolRoundtrips (${maxRoundtrips}) exceeded; aborting tool-use loop.`,
          );
        }

        // Execute all tool calls in parallel. Individual handler errors are
        // captured into the tool message payload so the model can recover;
        // only non-recoverable failures (abort) bubble out.
        //
        // Awaited through untilAborted: a handler takes no signal, so
        // awaiting it alone would hold an aborted send() — `loading` true,
        // its messages in the history — for as long as the handler runs. A
        // handler that returns after the abort still dispatches its
        // `ai-agent:tool-call-completed` (every `requested` gets one); its
        // result goes nowhere.
        const toolResults = await untilAborted(Promise.all(turn.toolCalls!.map(async (call) => {
          this._target.dispatchEvent(new CustomEvent("ai-agent:tool-call-requested", {
            detail: { toolCall: { ...call } },
            bubbles: true,
          }));
          // `options.tools` is the capability boundary for this send(). If
          // the model emits a call for a name that was not declared, we
          // refuse to invoke even when a handler exists in the instance /
          // process registry — otherwise a hallucinated or replayed tool
          // name could reach a registered handler that the caller never
          // exposed on this request (e.g. a privileged handler registered
          // for a different endpoint). The registries exist only to supply
          // the *handler* for a declaration whose `handler` field was
          // stripped (remote mode), not to widen the tool catalog.
          const tool = toolsByName.get(call.name);
          let handler: AiToolHandler | undefined;
          let reason: string | null = null;
          if (!tool) {
            reason = `Tool "${call.name}" is not defined on this send() invocation.`;
          } else {
            handler = tool.handler
              ?? this._toolHandlers.get(call.name)
              ?? getRegisteredTool(call.name);
            if (!handler) {
              reason = `Tool "${call.name}" has no handler (neither on the options.tools entry, the core's instance registry, nor the process registry).`;
            }
          }
          if (reason) {
            const content = JSON.stringify({ error: reason });
            // Emit the specific reason so consumers can distinguish a
            // capability-boundary rejection ("not defined on this send()")
            // from a deployment/config bug ("has no handler"). Collapsing
            // both into a generic "unknown tool" string hides a security-
            // relevant signal from observers of the event surface.
            this._target.dispatchEvent(new CustomEvent("ai-agent:tool-call-completed", {
              detail: { toolCall: { ...call }, error: reason },
              bubbles: true,
            }));
            return { toolCallId: call.id, content };
          }
          try {
            const args = call.arguments ? JSON.parse(call.arguments) : {};
            const result = await handler!(args);
            const content = typeof result === "string" ? result : JSON.stringify(result ?? null);
            if (typeof content !== "string") {
              // JSON.stringify returns undefined, not text, for a function, a
              // symbol, and an object whose toJSON() returns undefined. Such
              // a result is a failed call, like one JSON.stringify throws on
              // (a BigInt, a cycle): the model gets `{ error }`. Stored as
              // the tool message it would end the whole send().
              throw new Error(`Tool "${call.name}" returned a value that JSON cannot represent.`);
            }
            this._target.dispatchEvent(new CustomEvent("ai-agent:tool-call-completed", {
              detail: { toolCall: { ...call }, result },
              bubbles: true,
            }));
            return { toolCallId: call.id, content };
          } catch (err: unknown) {
            // The model gets the failure as this tool's answer — never as a
            // rejection of the round (see toolFailureMessage).
            const message = toolFailureMessage(err);
            this._target.dispatchEvent(new CustomEvent("ai-agent:tool-call-completed", {
              detail: { toolCall: { ...call }, error: message },
              bubbles: true,
            }));
            return { toolCallId: call.id, content: JSON.stringify({ error: message }) };
          }
        })), signal);
        throwIfAborted();

        for (const r of toolResults) {
          pushMessage({ role: "tool", content: r.content, toolCallId: r.toolCallId });
        }
        // Loop continues: next turn will include these tool messages in history.
      }
    } catch (e: unknown) {
      rollback();
      if (isCurrent()) {
        // `content` keeps the partial text; make its last event say so too.
        this._flushContentNow();
        // An abort is not a failure, and it wins over whatever the aborted
        // call ended with (an error body that had just been read, a stream
        // that broke off because of the abort): `error` is not set.
        if (!signal.aborted && !isAbortError(e)) this._setError(e);
        this._setStreaming(false);
        this._setLoading(false);
      }
      return null;
    } finally {
      if (isCurrent()) {
        this._abortController = null;
        this._rollbackInFlight = null;
        this._cancelFlush();
      }
    }
  }

  private async _fetchTurn(
    apiMessages: AiMessage[],
    options: AiRequestOptions,
    sendCall: SendCall,
  ): Promise<TurnResult | null> {
    const { signal, provider, providerOptions } = sendCall;

    // Every await goes through untilAborted. A real `fetch` rejects on an
    // abort by itself; a replacement or a mock may not, and a response that
    // had already arrived when abort() ran would otherwise still be used.
    const request = this._withProviderOptions(provider.buildRequest(apiMessages, options), provider, providerOptions);
    const response = await untilAborted(globalThis.fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal,
    }), signal);

    if (!response.ok) {
      // An abort while the error body is read ends as an abort, not as this
      // HTTP error (with an empty body, because the read was cut off).
      const errorBody = await untilAborted(response.text().catch(() => ""), signal);
      if (signal.aborted) throw abortError();
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      this._setError({
        status: response.status,
        statusText: response.statusText,
        body: errorBody,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      });
      // Null signals "failure observed + state already handled" to _doSend.
      return null;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const isEventStream = contentType.includes("text/event-stream");
    const shouldStream = (options.stream !== false) && isEventStream && response.body;

    if (shouldStream) {
      return await this._processStream(response.body!, sendCall);
    }

    const data = await untilAborted(response.json(), signal);
    if (signal.aborted) throw abortError();
    const parsed = provider.parseResponse(data);
    this._content = parsed.content;
    this._setContent(this._content);
    return {
      content: parsed.content,
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      finishReason: parsed.finishReason,
    };
  }

  private async _processStream(body: ReadableStream<Uint8Array>, sendCall: SendCall): Promise<TurnResult> {
    const { signal, provider } = sendCall;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let lastUsage: AiUsage | undefined;
    // Streaming providers emit finishReason on whichever chunk closes the
    // content turn (OpenAI's final `[DONE]`-adjacent chunk, Anthropic's
    // `message_delta`, Gemini's candidate-bearing chunk that also carries
    // `finishReason`). Accumulate last-non-undefined so a trailing usage-only
    // chunk (Gemini) does not clobber the reason seen on the earlier chunk.
    let lastFinishReason: AiFinishReason | undefined;
    // Whether the provider marked the end of the stream (`done: true`).
    let ended = false;
    const toolCallAcc = new Map<number, ToolCallAccumulator>();

    this._setStreaming(true);

    const applyToolCallDelta = (d: { index: number; id?: string; name?: string; argumentsDelta?: string }) => {
      let entry = toolCallAcc.get(d.index);
      if (!entry) {
        entry = { id: undefined, name: undefined, arguments: "" };
        toolCallAcc.set(d.index, entry);
      }
      if (d.id !== undefined) entry.id = d.id;
      if (d.name !== undefined) entry.name = d.name;
      if (d.argumentsDelta !== undefined) entry.arguments += d.argumentsDelta;
    };

    // One SSE event of the stream.
    const consume = (sseEvent: SseEvent): void => {
      const result = provider.parseStreamChunk(sseEvent.event, sseEvent.data);
      if (!result) return;

      if (result.error) {
        // The provider answered 200 and then reported a failure inside the
        // stream (Anthropic's `event: error`, an `{ "error": … }` chunk).
        // That is a failed request like an HTTP error status: thrown here,
        // it ends the send() on `error` with the history rolled back,
        // instead of resolving with the text that happened to arrive first.
        const { type, message } = result.error;
        throw streamError(`The provider reported an error in the stream: ${type ? `${type}: ` : ""}${message}`);
      }

      if (result.delta) {
        this._content += result.delta;
        // Also for an event found after the stream closed: the flush is
        // replaced by the synchronous dispatch below, or by _doSend's catch
        // when the stream turns out to have failed.
        this._scheduleFlush();
      }

      if (result.usage) {
        lastUsage = this._mergeUsage(lastUsage, result.usage);
      }

      if (result.toolCallDeltas) {
        for (const d of result.toolCallDeltas) applyToolCallDelta(d);
      }

      if (result.finishReason !== undefined) {
        lastFinishReason = result.finishReason;
      }

      if (result.done) ended = true;
    };

    try {
      // Termination contract:
      //
      // - Providers that emit an explicit end-of-stream sentinel (OpenAI
      //   `[DONE]`, Anthropic `message_stop`) set `result.done = true`.
      //   We finish processing the *rest of the current batch* so
      //   trailing metadata events packed in the same reader.read()
      //   buffer are not discarded, then exit the outer loop so send()
      //   returns even if an OpenAI-compatible proxy (Ollama / vLLM /
      //   LiteLLM) keeps the HTTP stream open after the terminator.
      //
      // - Providers without a definitive sentinel (Gemini) must *not*
      //   set `done: true` on `finishReason`, because usage metadata is
      //   delivered in a separate SSE event that arrives after the
      //   final-content event (sometimes in the same read buffer, often
      //   in a later one). For those, the loop exits when the server
      //   closes the stream naturally and `reader.read()` resolves with
      //   `{ done: true }`.
      //
      // - A stream that closes with neither of the two — no `done: true`,
      //   no `finishReason` on any chunk — was cut off. That is decided
      //   after the loop, once the trailing events have been read.
      while (!ended) {
        // Through untilAborted, so abort() ends the read at once even when
        // the body does not follow the request's signal.
        const { done, value } = await untilAborted(reader.read(), signal);
        if (signal.aborted) throw abortError();
        if (done) break;

        const text = decoder.decode(value, { stream: true });
        // Do NOT stop at the event that sets `ended`: drain same-batch
        // events (notably Gemini's usage-only event immediately following
        // the finishReason-carrying content event when both parse out of
        // one reader.read() buffer). The outer loop exits on the next
        // while-check.
        for (const sseEvent of parser.feed(text)) consume(sseEvent);
      }
      // Flush any incomplete multibyte sequence left in the TextDecoder, then
      // flush the SSE parser for any unterminated event.
      const remaining = decoder.decode();
      if (remaining) {
        for (const sseEvent of parser.feed(remaining)) consume(sseEvent);
      }
      const trailing = parser.flush();
      if (trailing) consume(trailing);
    } finally {
      // `reader.releaseLock()` alone would leave the response body stream
      // alive — an OpenAI-compatible proxy (Ollama / vLLM / LiteLLM) that
      // keeps the HTTP connection open after `[DONE]` / `message_stop`
      // would then hold a socket and any buffered bytes until GC. Calling
      // `reader.cancel()` propagates cancellation to the underlying source
      // so `fetch` can free the socket immediately. Fire-and-forget with a
      // swallowed rejection: awaiting would gate send()'s return on a
      // potentially-slow cancel implementation, and any error here is
      // irrelevant to the caller (the stream is already logically done on
      // the happy path; on the error path the outer try/catch has already
      // captured the failure).
      reader.cancel().catch(() => {});
    }

    // A stream that closed with neither an end marker (`done`) nor a finish
    // reason was cut off — by a proxy, a gateway timeout, a server that gave
    // up — however cleanly the connection closed. What arrived is not the
    // answer: the text may stop mid-sentence, and a tool call's arguments
    // mid-JSON. Fail like a broken connection does, instead of storing it.
    // Either sign alone is enough: OpenAI-compatible servers that never send
    // `[DONE]` still send `finish_reason`, and Gemini has no end marker.
    if (!ended && lastFinishReason === undefined) {
      throw streamError("The response stream ended before the provider reported the end of the answer.");
    }

    // Flush final content synchronously so bindings settle before the next turn
    // (or before send() resolves on the terminal turn).
    this._cancelFlush();
    this._setContent(this._content);
    this._setStreaming(false);

    const toolCalls = this._materializeToolCalls(toolCallAcc);

    return {
      content: this._content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: lastUsage,
      finishReason: lastFinishReason,
    };
  }

  private _materializeToolCalls(acc: Map<number, ToolCallAccumulator>): AiToolCall[] {
    // Order by provider-reported index so parallel tool calls keep their
    // original ordering across turns.
    const indices = Array.from(acc.keys()).sort((a, b) => a - b);
    const result: AiToolCall[] = [];
    for (const i of indices) {
      const entry = acc.get(i)!;
      if (!entry.id || !entry.name) {
        // An accumulator missing id or name is a provider bug or a truncated
        // stream — skip rather than surface a malformed tool call, but warn
        // in development so the drop does not silently turn a tool-use turn
        // into a terminal assistant turn.
        warnMalformedToolCall(i, entry);
        continue;
      }
      result.push({ id: entry.id, name: entry.name, arguments: entry.arguments });
    }
    return result;
  }

  private _mergeUsage(existing: AiUsage | undefined, incoming: Partial<AiUsage>): AiUsage {
    // Streaming providers may emit usage incrementally, so preserve previously known fields.
    const merged: AiUsage = {
      promptTokens: incoming.promptTokens ?? existing?.promptTokens ?? 0,
      completionTokens: incoming.completionTokens ?? existing?.completionTokens ?? 0,
      totalTokens: 0,
    };
    merged.totalTokens = merged.promptTokens + merged.completionTokens;
    // Optional counts (prompt-cache accounting): the latest reported value
    // wins, like the fields above. A count nobody reported gets no key —
    // `usage` goes over the remote wire, which refuses `undefined`.
    const cacheReadTokens = incoming.cacheReadTokens ?? existing?.cacheReadTokens;
    if (cacheReadTokens !== undefined) merged.cacheReadTokens = cacheReadTokens;
    const cacheCreationTokens = incoming.cacheCreationTokens ?? existing?.cacheCreationTokens;
    if (cacheCreationTokens !== undefined) merged.cacheCreationTokens = cacheCreationTokens;
    return merged;
  }

  private _accumulateUsage(existing: AiUsage | null, incoming: AiUsage): AiUsage {
    if (!existing) return { ...incoming };
    // Sum across the turns of one send() (the tool-use loop makes several
    // provider calls).
    const total: AiUsage = {
      promptTokens: existing.promptTokens + incoming.promptTokens,
      completionTokens: existing.completionTokens + incoming.completionTokens,
      totalTokens: existing.totalTokens + incoming.totalTokens,
    };
    // An optional count (prompt-cache accounting) is carried once any turn
    // reported it; a turn that did not report it adds nothing. A count nobody
    // reported gets no key — `usage` goes over the remote wire, which
    // refuses `undefined`.
    if (existing.cacheReadTokens !== undefined || incoming.cacheReadTokens !== undefined) {
      total.cacheReadTokens = (existing.cacheReadTokens ?? 0) + (incoming.cacheReadTokens ?? 0);
    }
    if (existing.cacheCreationTokens !== undefined || incoming.cacheCreationTokens !== undefined) {
      total.cacheCreationTokens = (existing.cacheCreationTokens ?? 0) + (incoming.cacheCreationTokens ?? 0);
    }
    return total;
  }
}
