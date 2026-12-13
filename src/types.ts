export interface ITagNames {
  readonly ai: string;
  readonly aiMessage: string;
}

export interface IWritableTagNames {
  ai?: string;
  aiMessage?: string;
}

/**
 * The values `remote.preSyncBehavior` accepts.
 *
 * @deprecated The setting no longer has any effect. `@wc-bindable/remote`
 * 0.13 removed its `preSyncBehavior` option and the `"eager"` mode: calls
 * `<ai-agent>` makes before the server's first `sync` response (an early
 * `provider` ack, `el.messages = [...]`, `send()`, `abort()` right after
 * connecting) are always held until that response has been processed, then
 * sent in call order (SPEC-extensions.md § Pre-sync call state machine), which
 * is what `"queue"`, the default, did. `"eager"` is still accepted, with a
 * dev-mode warning, and behaves like `"queue"`. See README § Calls made
 * before the initial sync.
 */
export type AiPreSyncBehavior = "queue" | "eager";

export interface IRemoteConfig {
  readonly enableRemote: boolean;
  readonly remoteSettingType: "env" | "config";
  readonly remoteCoreUrl: string;
  /**
   * The value last passed to `setConfig` (`"queue"` by default).
   *
   * @deprecated Ignored; calls before the initial sync are always queued.
   * See {@link AiPreSyncBehavior}.
   */
  readonly preSyncBehavior: AiPreSyncBehavior;
}

export interface IWritableRemoteConfig {
  enableRemote?: boolean;
  remoteSettingType?: "env" | "config";
  remoteCoreUrl?: string;
  /**
   * @deprecated Ignored; calls before the initial sync are always queued.
   * Still validated (`"queue"` or `"eager"`); `"eager"` logs a dev-mode
   * warning. Remove it from your config. See {@link AiPreSyncBehavior}.
   */
  preSyncBehavior?: AiPreSyncBehavior;
}

export interface IConfig {
  readonly autoTrigger: boolean;
  readonly triggerAttribute: string;
  readonly tagNames: ITagNames;
  readonly remote: IRemoteConfig;
}

export interface IWritableConfig {
  autoTrigger?: boolean;
  triggerAttribute?: string;
  tagNames?: IWritableTagNames;
  remote?: IWritableRemoteConfig;
}

export interface IWcBindableProperty {
  readonly name: string;
  readonly event: string;
  readonly getter?: (event: Event) => any;
}

export interface IWcBindableInput {
  readonly name: string;
  readonly attribute?: string;
}

export interface IWcBindableCommand {
  readonly name: string;
  readonly async?: boolean;
}

export interface IWcBindable {
  readonly protocol: "wc-bindable";
  /**
   * Integer protocol version. Typed as `number` (not the literal `1`) to mirror
   * `@wc-bindable/core`'s `WcBindableDeclaration` and the protocol's
   * forward-compatibility policy: an adapter built for version N MUST accept
   * declarations whose `version` is >= N. AiCore/Ai still emit `1`; widening the
   * type only keeps this declaration assignable as the protocol evolves.
   */
  readonly version: number;
  readonly properties: IWcBindableProperty[];
  readonly inputs?: IWcBindableInput[];
  readonly commands?: IWcBindableCommand[];
}

export type AiRole = "system" | "user" | "assistant" | "tool";

/**
 * Unified finish-reason enum. Providers ship distinct vocabularies
 * (OpenAI `stop|length|tool_calls|content_filter|function_call`,
 * Anthropic `end_turn|max_tokens|stop_sequence|tool_use|refusal|pause_turn`,
 * Google `STOP|MAX_TOKENS|SAFETY|RECITATION|BLOCKLIST|PROHIBITED_CONTENT|SPII|LANGUAGE|OTHER|...`);
 * each provider normalizes its native value into this enum.
 *
 * - `"stop"`: model completed naturally (OpenAI `stop`, Anthropic `end_turn`/`stop_sequence`, Google `STOP`).
 * - `"length"`: output was cut off by max-token budget.
 * - `"tool_use"`: turn ended because the assistant requested a tool call.
 *   Present even when the loop auto-executes the tool — consumers reading
 *   `messages[*].finishReason` can distinguish intermediate tool-use turns
 *   from the terminal assistant turn.
 * - `"safety"`: refused / blocked by provider safety classifier
 *   (OpenAI `content_filter`, Anthropic `refusal`,
 *   Google `SAFETY|RECITATION|BLOCKLIST|PROHIBITED_CONTENT|SPII|LANGUAGE`).
 *   Not an error — `send()` still resolves normally. Use this flag to branch
 *   UI (e.g. show a "declined" banner instead of a chat bubble).
 * - `"other"`: anything the library cannot confidently bucket (Anthropic
 *   `pause_turn`, Google `OTHER|MALFORMED_FUNCTION_CALL`, unknown strings
 *   from provider-proxy extensions). Do not treat as stop — inspect the
 *   raw provider response if disambiguation matters.
 */
export type AiFinishReason = "stop" | "length" | "tool_use" | "safety" | "other";

export interface AiToolCall {
  id: string;
  name: string;
  // Providers return arguments as a JSON string (OpenAI/Azure) or object
  // (Anthropic/Google). We normalize to a JSON string so consumers parse once,
  // and providers stringify once when emitting.
  arguments: string;
}

export interface AiContentTextPart {
  type: "text";
  text: string;
}

export interface AiContentImagePart {
  type: "image";
  // http(s):// URL or a data:image/...;base64,... URL. Providers that cannot
  // consume external URLs directly (Google Gemini) accept only data: URLs;
  // the caller is responsible for fetching+encoding in that case.
  url: string;
  // Hint for providers that need an explicit media type when the URL alone
  // doesn't reveal it (Anthropic's base64 source, Gemini's inlineData).
  // Defaults to inference from the data: URL header when omitted.
  mediaType?: string;
}

export type AiContentPart = AiContentTextPart | AiContentImagePart;

// Message content is either a plain string (text-only, the common case) or
// an ordered array of parts (multimodal). Providers accept arrays on user
// messages; assistant/system/tool messages that carry an array are flattened
// to the concatenated text parts before being sent on the wire.
export type AiContent = string | AiContentPart[];

export interface AiMessage {
  role: AiRole;
  content: AiContent;
  // Assistant turn's tool call requests, when present. Absence or empty array
  // means "no tools requested" — a terminal assistant message.
  toolCalls?: AiToolCall[];
  // Set only when role === "tool". Correlates this message with the assistant
  // tool call that produced it via AiToolCall.id.
  toolCallId?: string;
  // Populated by AiCore on assistant messages it appends to history. Normalized
  // from the provider's native finish/stop field; see AiFinishReason. Absent on
  // user / system / tool messages and on history injected via `messages =`
  // (assign it yourself if the history you're restoring carried one).
  finishReason?: AiFinishReason;
  // Provider-specific hints the default transport cannot express through the
  // neutral surface (prompt caching, safety-setting overrides, etc.). Keyed by
  // provider namespace so unrelated providers ignore each other's hints:
  //
  //   providerHints: { anthropic: { cacheControl: { type: "ephemeral" } } }
  //
  // The library passes the inner object through verbatim at wire-build time —
  // no schema validation, no normalization. A misspelled key is a silent no-op
  // rather than a request-time error. Consult each provider's docs for the
  // accepted shapes (supported keys listed in README §Provider Details).
  providerHints?: Record<string, any>;
}

export interface AiTool {
  name: string;
  description: string;
  // JSON Schema describing the argument shape. Passed to providers as-is.
  parameters: Record<string, any>;
  // Handler invoked with parsed arguments. Return value is stringified via
  // JSON.stringify when not already a string, and delivered as the tool
  // message content in the next turn.
  //
  // Optional so remote deployments can send tool declarations over the wire
  // (handlers are not serializable). When absent, AiCore falls back to the
  // process-wide registry populated via `registerTool()`. At least one of the
  // two must be present at invocation time, or the call resolves to an error
  // tool message.
  handler?: (args: any) => unknown | Promise<unknown>;
}

export type AiToolChoice = "auto" | "none" | { name: string };

export interface AiUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  // `promptTokens` is the whole input of the call for every provider, the
  // part that went through the prompt cache included. (Up to 0.5.0 the
  // Anthropic provider reported only the uncached remainder here.)
  //
  // Prompt-cache accounting: how much of `promptTokens` was read from the
  // cache, and how much was written to it. Both are parts of `promptTokens`,
  // not additions to it. A key is present only when the provider reports
  // the count — absent (not `undefined`, not 0) otherwise. A reported 0 is
  // kept: it says "caching was looked at and nothing was read / written",
  // which is how a cache miss shows up. `cacheCreationTokens` is reported by
  // Anthropic only.
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface AiRequestOptions {
  model: string;
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  system?: string;
  apiKey?: string;
  baseUrl?: string;
  apiVersion?: string;
  tools?: AiTool[];
  // A forced choice (`{ name }`) applies to the first request of a send()
  // only; the following rounds of the tool loop leave the choice to the
  // model. "auto" and "none" are sent on every request.
  toolChoice?: AiToolChoice;
  // Defaults to 10. Guards against infinite tool-use loops when a model keeps
  // requesting tools indefinitely.
  maxToolRoundtrips?: number;
  // JSON Schema constraining the final assistant response to a structured
  // object. Each provider sets its own field (OpenAI/Azure `response_format`,
  // Google `responseSchema`, Anthropic `output_config.format`) and receives
  // the schema unchanged. Mutually exclusive with `tools`. The returned
  // content is the JSON text; the consumer calls JSON.parse themselves.
  responseSchema?: Record<string, any>;
  // Optional name tag forwarded to providers that accept it (OpenAI's
  // json_schema.name). Defaults to "response".
  responseSchemaName?: string;
  // OpenAI / Azure / OpenAI-compatible-only knob: how to emit
  // `stream_options: { include_usage: true }` in the request body. Required
  // to receive `usage` in streamed responses against the official OpenAI
  // endpoint, but rejected with HTTP 400 by some compatible servers
  // (older Ollama / vLLM builds, certain proxies).
  //
  // - `"auto"` (default): include only when `baseUrl` is unset, i.e.
  //   exactly when we know the endpoint is the official api.openai.com.
  //   Custom base URLs (proxies, gateways, OpenAI-compatible servers) are
  //   treated as potentially-incompatible and the field is omitted.
  // - `"always"`: include unconditionally. Use this when your custom
  //   `baseUrl` points at a transparent OpenAI proxy that supports the
  //   field — without it, streaming `usage` is silently dropped.
  // - `"never"`: never include. Use this when you're hitting an
  //   OpenAI-compatible server that 400s on `stream_options`.
  //
  // Other providers (Anthropic, Google) do not use `stream_options` and
  // ignore this field.
  streamOptions?: "auto" | "always" | "never";
}

export interface AiProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Request fields for one provider that this package has no option for:
 * `body` holds fields for the JSON request body, `headers` extra HTTP
 * headers. See `AiProviderOptions`.
 */
export interface AiProviderOptionsEntry {
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/**
 * `AiCore.providerOptions`: provider-specific request fields, keyed by
 * provider name (`"openai"`, `"anthropic"`, `"azure-openai"`, `"google"`,
 * or a custom provider's `name`). Only the entry of the provider that builds
 * the request is used.
 *
 * ```ts
 * core.providerOptions = {
 *   anthropic: {
 *     body: { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
 *     headers: { "anthropic-beta": "…" },
 *   },
 * };
 * ```
 *
 * The entry is added underneath the request the provider built: a body field
 * or header the provider already set is never replaced (nested objects are
 * merged the same way), so every `send` option keeps its meaning. The
 * headers that carry the API key are refused; the key goes in `apiKey`.
 *
 * This is a property of the Core, deliberately not a `send` option and not
 * declared in `wcBindable`: in remote mode a client has no way to set it,
 * and the server decides what is added to the provider request.
 */
export type AiProviderOptions = Record<string, AiProviderOptionsEntry>;

export interface AiToolCallDelta {
  // Provider-reported index identifying which tool call in the current
  // assistant turn this delta refers to. Required because multiple tool
  // calls may be emitted in parallel within a single streamed turn.
  index: number;
  id?: string;
  name?: string;
  // Fragment of the arguments JSON string; accumulated across deltas by AiCore.
  argumentsDelta?: string;
}

/**
 * A failure the provider reported inside a stream it had answered with HTTP
 * 200 (Anthropic's `event: error`, an `{ "error": … }` chunk from OpenAI or
 * Gemini). See `AiStreamChunkResult.error`.
 */
export interface AiStreamChunkError {
  // The provider's name for the kind of failure, when it gives one
  // (Anthropic `overloaded_error`, OpenAI `server_error`, Gemini
  // `UNAVAILABLE`).
  type?: string;
  message: string;
}

export interface AiStreamChunkResult {
  delta?: string;
  usage?: Partial<AiUsage>;
  // Providers may emit multiple tool-call deltas per SSE event (OpenAI does
  // this for parallel tool calls). Keep as an array so each delta can carry
  // its own `index`.
  toolCallDeltas?: AiToolCallDelta[];
  // Normalized finish reason reported by the provider on the terminal chunk
  // of a turn. Streamed turns may emit `finishReason` on the same chunk as
  // the stream sentinel (OpenAI, Anthropic) or on a content-block chunk
  // shortly before a separate usage-only chunk (Gemini). AiCore keeps the
  // *last* non-undefined value seen across the turn.
  finishReason?: AiFinishReason;
  // Set when this chunk is the provider reporting that the request failed
  // after the 200 was sent. AiCore then ends the send() as a failure: `error`
  // becomes an `AiStreamError` naming `type` and `message`, the history is
  // rolled back, and send() resolves to null. A provider that never sets it
  // behaves as before.
  error?: AiStreamChunkError;
  // True on the provider's end-of-stream marker (OpenAI `[DONE]`, Anthropic
  // `message_stop`). A stream that closes with neither `done: true` nor a
  // `finishReason` on any chunk counts as cut off, and the send() fails: a
  // custom provider must report at least one of the two.
  done: boolean;
}

export interface IAiProvider {
  // The key of this provider's entry in `AiCore.providerOptions`. The
  // built-in providers are named as the `provider` attribute names them
  // ("openai", "anthropic", "azure-openai", "google"). A custom provider
  // without a name gets no provider options.
  readonly name?: string;
  buildRequest(messages: AiMessage[], options: AiRequestOptions): AiProviderRequest;
  parseResponse(data: any): {
    content: string;
    toolCalls?: AiToolCall[];
    usage?: AiUsage;
    finishReason?: AiFinishReason;
  };
  parseStreamChunk(event: string | undefined, data: string): AiStreamChunkResult | null;
}

export interface AiHttpError {
  status: number;
  statusText: string;
  body: string;
  // Seconds to wait before retrying, parsed from the response's `Retry-After`
  // header when present. Populated on any status that ships the header (most
  // commonly 429 and 503, occasionally 529 from Anthropic on overload). Both
  // delta-seconds and HTTP-date forms of the header are normalized to seconds;
  // past-dated or unparseable values are omitted. The library itself still does
  // not retry — this is exposed so a consumer building a retry queue can honor
  // the provider's hint without reparsing `body`.
  retryAfter?: number;
}

/**
 * JSON-safe snapshot of a non-HTTP failure (network error, provider
 * `buildRequest` throw, `maxToolRoundtrips` exceeded, unparseable response,
 * …) as held by `AiCore.error` and carried in the Core's `ai-agent:error`
 * event detail.
 *
 * It is a frozen plain object rather than an `Error` instance because
 * `@wc-bindable/remote` >= 0.10 only transmits strict `JsonValue`s
 * (SPEC-extensions.md § Design invariants, invariant 3): an `Error` — even
 * one with a `toJSON` — has a non-`Object.prototype` prototype, so its
 * `update` would be dropped and its `sync` value reported in
 * `getterFailures`, leaving a remote client's `error` stuck at `null`.
 *
 * It carries no `stack`: this is the value `RemoteShellProxy` sends to the
 * browser, and a server-side stack trace (internal paths, dependency layout)
 * must not cross that untrusted boundary (SPEC-extensions.md § Error
 * envelope, "Security note on `stack` and `cause`"). The exception itself,
 * stack included, stays in-process as `AiCore.originalError`.
 *
 * `<ai-agent>` revives this shape into an `Error` for `el.error` and for
 * `bind()` consumers of the element, in both local and remote mode. In local
 * mode that `Error` carries the stack of the original exception (the Core
 * runs in the same page); in remote mode it carries none of the server's.
 */
export interface AiSerializedError {
  readonly name: string;
  readonly message: string;
}

export interface AiAgentCoreValues {
  content: string;
  messages: AiMessage[];
  usage: AiUsage | null;
  // Why the answer of the last completed send() ended; null while a send()
  // is running, after an aborted or failed one, and when the provider
  // reported no reason. Same value as that answer's `messages` entry.
  finishReason: AiFinishReason | null;
  loading: boolean;
  streaming: boolean;
  // The Core holds JSON-safe data only (see AiSerializedError).
  error: AiHttpError | AiSerializedError | null;
}

export interface AiAgentValues extends AiAgentCoreValues {
  // The element revives AiSerializedError into an Error instance, so
  // element-level consumers keep seeing `Error` (narrower than the Core's
  // type: every Error structurally satisfies AiSerializedError).
  error: AiHttpError | Error | null;
  trigger: boolean;
}
