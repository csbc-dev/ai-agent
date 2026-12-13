# CLAUDE.md

This repository (`@csbc-dev/ai-agent`) is a re-package of [`@wc-bindable/ai`](https://github.com/wc-bindable-protocol/wc-bindable-protocol/tree/main/packages/ai), incorporated as a member of the csbc-dev/arch architecture family. The two documents below summarize the prerequisites for understanding the design.

---

## 1. wc-bindable-protocol overview

A framework-agnostic, minimal protocol that lets any class extending `EventTarget` declare its own reactive properties. Reactivity systems in React / Vue / Svelte / Angular / Solid and others can bind to such components without writing framework-specific glue code.

### Core idea

- The component author declares **what** is bindable
- The framework consumer decides **how** to bind it
- Neither side needs to know about the other

### How to declare

Simply write the schema in a `static wcBindable` field.

```javascript
class MyFetchCore extends EventTarget {
  static wcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      { name: "value",   event: "my-fetch:value-changed" },
      { name: "loading", event: "my-fetch:loading-changed" },
    ],
    inputs:   [{ name: "url" }, { name: "method" }],   // optional
    commands: [{ name: "fetch", async: true }, { name: "abort" }],  // optional
  };
}
```

| Field | Required | Role |
|---|---|---|
| `properties` | ✅ | Properties whose state changes are notified via `CustomEvent` (output) |
| `inputs` | — | Settable properties (input; declaration only — no automatic synchronization) |
| `commands` | — | Invokable methods (for remote proxies and tooling) |

### Binding mechanism

An adapter only needs to:

1. Read `target.constructor.wcBindable`
2. Verify `protocol === "wc-bindable" && version === 1`
3. For each `property`, immediately read `target[name]` to deliver the initial value, then subscribe to `event`

`bind()` is at most ~20 lines. A framework adapter can be written in a few dozen lines.

### Out of scope (intentional)

- Automatic two-way synchronization (input propagation is the caller's responsibility)
- Form integration
- SSR / hydration
- Value-type / schema validation

### Why EventTarget

By requiring `EventTarget` rather than `HTMLElement` as the minimum, the same protocol works in non-browser runtimes such as Node.js, Deno, and Cloudflare Workers. Since `HTMLElement` is a subclass of `EventTarget`, Web Components are automatically compatible.

Reference: [wc-bindable-protocol/SPEC.md](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC.md)

---

## 2. Core/Shell Bindable Component (CSBC) architecture overview

Built on top of wc-bindable-protocol, CSBC is an architecture that **moves business logic — especially asynchronous code — out of the framework layer and into the Web Component layer**, structurally eliminating framework lock-in.

### The problem it solves

The real source of framework migration cost is not UI compatibility but **async logic tightly coupled to framework-specific lifecycle APIs (`useEffect` / `onMounted` / `onMount` …)**. Templates can be rewritten mechanically, but async code requires semantic understanding, which sends porting cost soaring.

### Three-layer structure

1. **Headless Web Component layer** — encapsulates async work (fetch / WebSocket / timers, etc.) and state (`value`, `loading`, `error`, …) internally. Has no UI; behaves as a pure service layer.
2. **Protocol layer (wc-bindable-protocol)** — exposes that state outward via `static wcBindable` + `CustomEvent`.
3. **Framework layer** — connects to the protocol through a thin adapter and renders the received state. **No async code lives here.**

### Core / Shell separation

The Headless layer is further decomposed in two. **The single invariant is not "the Shell is always thin," but where decisions live**:

- **Core (`EventTarget`) — owns decisions**
  Business logic, policy, state transitions, authorization-related behavior, event emission. If kept DOM-free it can travel to Node.js / Deno / Workers.
- **Shell (`HTMLElement`) — owns only the execution that cannot be delegated**
  Framework wiring, DOM lifecycle, browser-only operations.

The key design pattern is **target injection**: the Core constructor accepts an arbitrary `EventTarget` and dispatches all events to it. When the Shell passes `this`, the Core's events fire directly from the DOM element without any re-dispatch.

### Four canonical cases

| Case | Core location | Shell role | Examples |
|---|---|---|---|
| A | Browser | Thin wrapper around a browser-bound Core | `auth0-gate` (local) |
| B1 | Server | Thin Shell as a command-mediating proxy | **`ai-agent` (remote)** |
| B2 | Server | Observation-only thin Shell (subscribes to a remote session) | `feature-flags` |
| C | Server | Shell that runs a browser-bound data plane | `s3-uploader`, `passkey-auth`, `stripe-checkout` |

Case C is **first-class**, not a deviation from CSBC. It arises whenever a data plane can only run in the browser (direct uploads, WebRTC, WebUSB, `File System Access API`, gesture-dependent actions, Stripe Elements for PCI-scope avoidance, etc.). A thicker Shell does **not** violate CSBC **as long as the decisions stay in the Core.**

> Invariant:
> **The Core owns every decision. The Shell owns only execution that cannot be delegated.**

### The three boundaries it crosses

| Boundary | Crossing actor | Mechanism |
|---|---|---|
| Runtime boundary | Core (`EventTarget`) | DOM-free; runs on Node / Deno / Workers |
| Framework boundary | Shell (`HTMLElement`) | Attribute mapping + `ref` binding |
| Network boundary | `@wc-bindable/remote` | Proxy EventTarget + JSON wire protocol |

`@wc-bindable/remote` consists of `RemoteShellProxy` (server side) and `RemoteCoreProxy` (client side), pushing the Core fully onto the server while keeping the client-side `bind()` unchanged. The default transport is WebSocket, but anything satisfying the minimal `ClientTransport` / `ServerTransport` interfaces (MessagePort, BroadcastChannel, WebTransport, …) can be substituted.

### Position of this package

`@csbc-dev/ai-agent` is **Case B1**: every AI inference decision (provider selection, streaming, tool-call loop, conversation state) lives in `AiCore` (Core, `EventTarget`), and `<ai-agent>` (Shell, `HTMLElement`) only handles local exposure of bindable state and command forwarding. In remote mode the Core is placed on the server, so API keys and authorization never leak to the client.

Reference: [csbc-dev/arch (formerly hawc)](https://github.com/csbc-dev/arch/blob/main/README.md)

---

## 3. This package (`@csbc-dev/ai-agent`) overview

A declarative AI inference component. It implements streaming and multi-provider support (OpenAI / Anthropic / Azure OpenAI / Google Gemini) **without any provider SDK** (`fetch` + `ReadableStream` + an in-house SSE parser) and exposes the result through wc-bindable-protocol. It carries no visual UI — it is an **I/O node** that connects LLM inference to reactive state.

The only runtime dependencies are [`@wc-bindable/core`](../wc-bindable-core) and [`@wc-bindable/remote`](../wc-bindable-remote).

### Directory layout

```
src/
├── index.ts                 Public API barrel
├── server.ts                Node entry (@csbc-dev/ai-agent/server): headless barrel, no HTMLElement
├── withoutThrowInternals.ts ServerTransport wrapper that strips stack / cause from throw replies (defence in depth; see Remote mode)
├── bootstrapAi.ts           Entry: setConfig + registerComponents
├── registerComponents.ts    Idempotent guard wrapper around customElements.define
├── config.ts                Global config (tagNames / autoTrigger / remote)
├── autoTrigger.ts           data-aitarget click delegation handler (refcounted)
├── toolRegistry.ts          Process-wide tool handler registry (used in remote mode)
├── types.ts                 Public types (AiMessage / AiTool / AiHttpError, etc.)
├── debug.ts / raiseError.ts Dev-time warnings and error formatting
├── omitUndefinedProperties.ts  Drops `undefined`-valued keys before values reach the remote wire
├── core/
│   ├── AiCore.ts            Core (EventTarget) — history, streaming, tool loop
│   ├── cloneMessage.ts      Deep-clone for AiMessage (prevents history mutation)
│   ├── providerOptions.ts   Validates `providerOptions` and adds an entry to a provider's request
│   └── validateMessages.ts  Input validation for messages
├── components/
│   ├── Ai.ts                Shell (<ai-agent>) — supports both local and remote modes
│   └── AiMessage.ts         <ai-message> — thin tag for declaring history as children
├── providers/               Per-provider wire-protocol translation
│   ├── OpenAiProvider.ts
│   ├── AnthropicProvider.ts
│   ├── AzureOpenAiProvider.ts (extends OpenAI)
│   ├── GoogleProvider.ts
│   ├── contentHelpers.ts        Multimodal content normalization
│   ├── streamError.ts           Shapes a provider's in-stream error payload into AiStreamChunkError
│   └── validateRequestOptions.ts
├── streaming/
│   └── SseParser.ts             Provider-agnostic Server-Sent Events parser
└── auto/                    Side-effect-only entrypoints (shipped in npm artifact)
    ├── auto.js                  Calls bootstrapAi() immediately
    └── remoteEnv.js             Boots with remote.enableRemote=true + remoteSettingType=env
```

### Public API (`src/index.ts`)

- **Bootstrap**: `bootstrapAi(config?)` / subpaths `@csbc-dev/ai-agent/auto`, `@csbc-dev/ai-agent/auto/remoteEnv`
- **Core class**: `AiCore` (extends `EventTarget`, supports `target` injection)
- **Shell class**: `AiAgent` (alias of `Ai`, the implementation behind `<ai-agent>`)
- **Element class**: `AiMessageElement` (the implementation behind `<ai-message>`)
- **Providers**: `OpenAiProvider` / `AnthropicProvider` / `AzureOpenAiProvider` / `GoogleProvider`
- **Tool registry**: `registerTool` / `unregisterTool` / `getRegisteredTool` / `clearToolRegistry` (process-wide)
- **Config readers**: `getConfig()` / `getRemoteCoreUrl()` / `resetConfig()`
- **Types**: `AiMessage` / `AiTool` / `AiToolCall` / `AiContent(*)Part` / `AiHttpError` / `AiUsage` / `AiRequestOptions` / `AiAgentCoreValues` / `AiAgentValues` and more

### Server entry (`src/server.ts` → `@csbc-dev/ai-agent/server`)

A headless barrel with no `HTMLElement`, so it loads under plain Node: `AiCore`, the four providers, the tool registry, `withoutThrowInternals` / `WithoutThrowInternalsOptions`, and the Core types. It does not export the Shell, bootstrap, config or `AiAgentValues`. The root barrel pulls in `<ai-agent>` and fails under Node with `HTMLElement is not defined`, so server code imports from `/server`.

### Bindable surface

`AiCore.wcBindable` (exposed by the Core directly):

| Kind | Names | Events |
|---|---|---|
| properties (output) | `content` / `messages` / `usage` / `finishReason` / `loading` / `streaming` / `error` | `ai-agent:*-changed` (`ai-agent:finish-reason-changed`) / `ai-agent:error` |
| inputs | `provider` / `messages` | — |
| commands | `send` (async) / `abort` | — |

The Shell (`Ai.wcBindable`) adds a `trigger` property (`ai-agent:trigger-changed`) on top of the above, and declares the inputs that decide one request: `prompt`, `trigger` (in both lists, like `<wcs-fetch>`), `model`, `system`, `stream`, `temperature`, `maxTokens`, `tools`, `toolChoice`, `maxToolRoundtrips`, `responseSchema`, `responseSchemaName`.

- **`finishReason` is the terminal answer's reason only.** `_doSend` resets it to `null` with `usage`, and sets it once, right before `loading` turns `false`, to the stored assistant message's value. It is never set for an intermediate tool-use turn, an abort or a failure (the history is rolled back there). Keep that order: consumers read it from a `loading` listener.
- **Do not add these to `AiCore.wcBindable`.** It is the remote declaration: in remote mode `prompt` and the options travel as `send` arguments, and declaring them on the Core would let a client `set` them on the server's Core and change the declaration fingerprint.
- **Do not declare `apiKey`, `forwardCredentials`, `baseUrl`, `apiVersion`, `streamOptions`.** Where and how the request goes stays in markup; a key must not sit in page state.
- **`providerOptions` stays off every wire path.** It is a property of `AiCore` (and of `<ai-agent>` for local mode), and adds provider-specific body fields and headers to the request the provider built ([src/core/providerOptions.ts](src/core/providerOptions.ts)). Do not make it a `send` option (`AiRequestOptions` comes from the client in remote mode), do not declare it in either `wcBindable`, and do not send the element's value in remote mode: a page must have no way to add body fields or headers to the server's provider request. Keep the merge rule too: the provider's request always wins (nothing built from the `send` options is replaced, nested objects merge the same way), and the headers that carry the key (`Authorization`, `x-api-key`, `api-key`, `x-goog-api-key`) are refused at assignment.
- An undeclared member breaks `@wcstack/state` 1.21+ at its defaults: one unknown member fails the whole `<wcs-state>`, and a member only in `properties` is never written. [`__tests__/wcstackState.test.ts`](__tests__/wcstackState.test.ts) binds the element as `examples/*/wcstack-state` do, to catch that.

### Responsibilities by layer

- **`AiCore`** ([src/core/AiCore.ts](src/core/AiCore.ts)) — `Retry-After` header parsing, storing non-HTTP errors as a frozen JSON-safe `AiSerializedError` snapshot (`{ name, message }`, never an `Error` instance — see Remote mode below), `requestAnimationFrame`-batched streaming content updates, the tool-call loop (`maxToolRoundtrips` defaults to 10), `responseSchema` structured output, and an instance-scoped tool handler registry (`registerTool`/`unregisterTool`). Uses `target` injection so events fire directly from the Shell's DOM node.
- **`<ai-agent>`** ([src/components/Ai.ts](src/components/Ai.ts)) — In local mode constructs `new AiCore(this)`; in remote mode connects to the server-side Core through `RemoteCoreProxy` + `WebSocketClientTransport` from `@wc-bindable/remote`. Holds `prompt` / `tools` / `toolChoice` / `maxToolRoundtrips` / `responseSchema` and assembles them into `AiRequestOptions` on `send()`.
- **Provider layer** — Translates each vendor's request/response shape to and from `AiMessage` ⇄ `AiProviderRequest` / `AiStreamChunkResult`. Each built-in provider has a `name` equal to its `provider` attribute value; `AiCore` uses it to pick the provider's entry of `providerOptions`. `AiFinishReason` (`stop|length|tool_use|safety|other`) and `toolCallDeltas` (parallel tool calls) are normalized to a unified vocabulary as well.
  - **`AnthropicProvider` sends `anthropic-dangerous-direct-browser-access: true` only in the development shape**: a page (`document` exists), an `apiKey`, and the official endpoint (`baseUrl` unset or `https://api.anthropic.com`). `api.anthropic.com` refuses a browser's CORS preflight without it. Do not widen the condition: a cross-origin proxy's CORS allow-list would have to name the header, so sending it to a custom `baseUrl` can break a working setup, and a server-side `AiCore` must not claim browser access.
  - **`AnthropicProvider` sends `responseSchema` as `output_config.format` (`json_schema`), schema unchanged, and leaves `stream` as set.** Do not go back to a synthetic tool forced through `tool_choice` (0.4.2 and earlier), not even as a fallback: Fable 5.1 / 5.2, Sonnet 5.5 and Opus 5.5 answer a forced `tool_choice` with a 400, and a provider cannot tell which model will. Do not rewrite the schema to make it pass either (adding `additionalProperties: false`, dropping `minimum` / `maximum`): the API's 400 names the keyword, and the other providers get the schema unchanged too.
  - **`usage.promptTokens` is the whole input of a call for every provider**, and `cacheReadTokens` / `cacheCreationTokens` are parts of it. `AnthropicProvider` adds `input_tokens` and the two cache counts (the Messages API reports `input_tokens` as the uncached remainder only); OpenAI's `prompt_tokens` and Gemini's `promptTokenCount` already are the whole input. Do not go back to `input_tokens` alone (0.5.0 and earlier). In an Anthropic stream the input side is taken from one event as a whole: `message_start`, or a `message_delta` that carries `input_tokens`; cache counts without `input_tokens` are ignored there, because they cannot rebuild the sum.

### Remote mode

`RemoteShellProxy` (server) / `RemoteCoreProxy` (client) from `@wc-bindable/remote` push the Core onto the server. The client-side `<ai-agent>` is unchanged; tool handlers registered via `registerTool()` on the server are invoked by the Core there, so API keys and authorization logic never reach the browser. Setting `remote.remoteSettingType` to `"env"` resolves the WebSocket URL from `process.env.AI_REMOTE_CORE_URL` or `globalThis.AI_REMOTE_CORE_URL`.

The package pins `@wc-bindable/core` / `@wc-bindable/remote ^0.14.0` (upstream's 1.0 migration guide is `MIGRATION.md` in wc-bindable-protocol). The remote layer adds a **declaration fingerprint** on every sync — the client compares the server's `AiCore.wcBindable` surface to its own and warns on version skew before it surfaces as a per-message rejection — plus capabilities negotiation; a sync response without the wire baseline (`setAck` / `undefinedProperties` / `getterFailures`, full fingerprint) is refused with `WC_BINDABLE_PROTOCOL_ERROR`. Calls made before the first sync response are always queued (upstream removed `preSyncBehavior` / `"eager"` in 0.13), and the sync has a 30 s deadline (`WC_BINDABLE_SYNC_TIMEOUT`, after which the proxy is terminal); see the comment in `Ai._connectRemote`. `config.remote.preSyncBehavior` is kept as a deprecated, ignored field so 0.3 configs still compile and validate: do not pass it to the proxy, and do not remove it from the types without a breaking release. `<ai-agent>` injects a dev-gated `logger` (`remoteLogger` in [src/debug.ts](src/debug.ts)) into `createRemoteCoreProxy` so these remote-layer diagnostics carry the package prefix and respect the same `isDevelopment()` gate as the rest of the warnings. The protocol identifier is still `wc-bindable` v1; the `version` field in [src/types.ts](src/types.ts) is typed `number` (not the literal `1`) to match the protocol's forward-compatibility policy. The package has no `engines` field on purpose, although upstream 0.13+ declares `engines.node >=22`.

Since 0.10 both proxies validate every value they **send** as a strict `JsonValue` (SPEC-extensions.md § Design invariants, invariant 3), and since 0.13 every value they **receive** too: `undefined` anywhere inside a value, `Date`, `NaN`, class instances (including `Error`, even with `toJSON`), strings with an unpaired surrogate, and nesting deeper than 256 are rejected, never coerced. This drives several deliberate shapes that look unusual — do not "simplify" them:

- **`AiCore.error` holds a frozen plain `AiSerializedError`, not an `Error`.** `RemoteShellProxy` reads `core.error` directly for `sync` and the event `detail` for `update`, so both must be JSON-safe; an `Error` there means a dropped update / `getterFailures` and a remote `el.error` stuck at `null`. Do not add a getter to `AiCore.wcBindable` instead — the server builds its updates from that declaration and `Ai.wcBindable` spreads it.
- **The `AiCore.error` snapshot is `{ name, message }` and has no `stack`** (SPEC-extensions' Security note: omit `stack` on an untrusted boundary). Do not add `stack` back; the stack stays server-side on `originalError`.
  - Local `<ai-agent>` restores the original stack through `snapshotSources` (a WeakMap in `AiCore.ts`) and `inProcessErrorStack`. Do not put a stack back on the snapshot to achieve that, and do not use the wire's `value.stack` in `_reviveError`.
- **`narrowError` never throws**: `_doSend`'s catch runs it before `loading` is reset. The HTTP-shape check takes precedence over the message-object check. A message object contributes only `name` / `message` and gets no `cause` (same as s3-uploader's `toError`). A value `String()` rejects becomes `UNSTRINGIFIABLE_THROWN_VALUE`. The AbortError check in `_doSend`'s catch uses `isAbortError`, because `instanceof` itself can throw on some values.
- **`AiCore.originalError` is the in-process exception behind `error`, deliberately undeclared** (same name and meaning as `S3Core.originalError` in s3-uploader). `_setError` sets `_errorSource` via `toOriginalError` *before* dispatching `ai-agent:error`, and clears it together with `error`.
  - A thrown `Error` is kept as the same instance. An `AiHttpError` becomes an `Error` named `"AiHttpError"` (`HTTP <status> <statusText>`) whose non-enumerable `cause` is the original value (the `_fetchTurn` fields or the thrown `Response` / object). Any other value is the `Error` that `narrowError` built, so name / message / stack match `error`.
  - Do not add it to `AiCore.wcBindable`: an `Error` fails the JsonValue gate (dropped updates, `getterFailures`), and it would change the declaration fingerprint. Do not copy or freeze it. Validation rejections and aborts never set it.
- **`withoutThrowInternals` (`@csbc-dev/ai-agent/server`) only strips `stack` and `cause` from `throw` messages.** It keeps `name` / `message` / `code` and never touches `sync` / `update` / `return`. `onThrow` receives the envelope before stripping, and a throwing `onThrow` still lets the reply go out. Do not export it from the browser barrel.
  - Upstream fixed wc-bindable-protocol#38 in 0.11: `RemoteShellProxy` omits both unless constructed with `includeStack` / `includeCause: true`, so `onThrow` sees them only then. The helper is public API and defence in depth for that opt-in; do not remove it, and do not document it as needed for the defaults.
- **A message that quotes caller input cuts it by code points** (`Array.from(url).slice(0, 50)` in `GoogleProvider`), not with `String.prototype.slice`: a cut inside a surrogate pair leaves an unpaired surrogate, the message becomes `AiCore.error`, and 0.13 drops that update.
- **A tool handler's throw is stringified by `toolFailureMessage`** (the same rules as `narrowError`) into the tool message. It never throws and is never recorded on `error`; `null` / `undefined` stay `String()`.
- **`Ai.wcBindable`'s `error` descriptor has a getter** that revives the snapshot (memoized per snapshot in `Ai._reviveError`), and `el.error` revives it in local mode too, so the element still exposes `Error` instances to `el.error` and `bind()` consumers in both modes.
- **Remote `send()` omits unset options with conditional spreads** (mirroring the local path). Never substitute `null`: `AiCore.send` rejects `null` for `temperature` / `maxTokens` / `maxToolRoundtrips` / `responseSchema` / `streamOptions`.
- **`undefined`-valued properties are omitted, everything else is left for the wire validator** ([src/omitUndefinedProperties.ts](src/omitUndefinedProperties.ts)). `cloneMessage` applies it to parts / tool calls / `providerHints`, the remote `messages` setter sends `value.map(cloneMessage)`, and remote `send()` applies it to the prompt, tools, `toolChoice` and `responseSchema`. It must not coerce `Date` / `NaN` / class instances — that would reintroduce the silent reshaping 0.10 removed.
- **`Ai._isTransportError` classifies by `error.code` alone.** Transport = `TERMINAL_FAILURE` / `DISPOSED` / `TIMEOUT` / `PRE_SYNC_QUEUE_FULL` / `SYNC_TIMEOUT`. These are consumer-only codes, which the proxy re-codes to `REMOTE_THROW` when a server sends them, so a server error can never pass for a transport failure. `PROTOCOL_ERROR`, `INVALID_JSON_VALUE`, `WCB_REMOTE_PENDING_LIMIT` and everything else is re-thrown; `ABORTED` resolves `null` without an error. A code-less error is never transport: since 0.11 (wc-bindable-protocol#39) the proxy codes every failure it builds (a transport `send()` throw is `TERMINAL_FAILURE` with the raw error as `cause`), so a code-less one is a server error. The 0.10-era fallbacks (raw `DOMException`, `WebSocketClientTransport:` prefix, `TimeoutError` name) were removed on purpose; do not add name / message / type matches back.
- **`abort()` cancels a remote `send()` still waiting for the `provider` ack on the client** (`_sendAbort`, replaced on every abort and on removal). Sending only the `abort` command is not enough: it reaches the server ahead of the `send` and is a no-op there.
- **Removing the element settles every pending remote `send()` as a transport failure (`WC_BINDABLE_DISPOSED`)**, whether the call is on the wire, queued, or still waiting for the `provider` ack.
  - `send()` captures `this._proxy` when called and always invokes on it; it is never re-routed to a newer connection.
  - `disconnectedCallback` drops `_providerUpdate` / `_lastProviderError` and replaces `_sendAbort` without aborting it. It dispatches the loading / streaming reset from the detached values last.
  - Do not check `this._isRemote` after the ack wait, and do not keep the provider state across a removal. Otherwise the ack's DISPOSED rejects `send()` and refuses sends on the next connection, and an `abort()` after the removal turns those calls into aborts.
- **A failed `provider` ack is classified by `_isTransportError` too.**
  - Transport failure (including `SYNC_TIMEOUT` when the server never answers the sync): `send()` resolves `null` without sending, `error` is set, and the busy state is reset. Later sends are refused the same way until `provider` is set again.
  - Anything else: `send()` rejects.

### Configuration (`config.ts`)

| Key | Default | Purpose |
|---|---|---|
| `autoTrigger` | `true` | Enables `data-aitarget` click delegation |
| `triggerAttribute` | `"data-aitarget"` | Delegation attribute name |
| `tagNames.ai` | `"ai-agent"` | Custom element name (validated) |
| `tagNames.aiMessage` | `"ai-message"` | Element name for declaring history |
| `remote.enableRemote` | `false` | Toggles remote mode |
| `remote.remoteSettingType` | `"config"` | URL resolution method (`"config"` or `"env"`) |
| `remote.remoteCoreUrl` | `""` | WS URL when `remoteSettingType="config"` |
| `remote.preSyncBehavior` | `"queue"` | Deprecated and ignored (calls before the initial sync are always queued). Still validated (`"queue"` / `"eager"`); `"eager"` warns once in development |

`setConfig` validates the custom element name grammar (`/^[a-z][a-z0-9\-_.]*-[a-z0-9\-_.]*$/`) and the `remoteSettingType` enum at the boundary. `getConfig()` returns a deeply frozen clone.

### Build and test

```bash
npm run build          # tsc → dist/
npm run dev            # tsc --watch
npm test               # vitest run __tests__   (unit, happy-dom)
npm run test:watch
npm run test:coverage  # v8 coverage
npm run test:integration # build → playwright (tests/, browser integration)
```

- Unit tests: [`__tests__/`](__tests__/) (vitest + happy-dom)
- Integration tests: [`tests/`](tests/) ([playwright.config.ts](playwright.config.ts)). The Playwright server ([tests/integration/server.ts](tests/integration/server.ts)) runs `AiCore` from `src/server.ts` (the `/server` entry, from source) behind `withoutThrowInternals`, like `examples/remote/server`. Both servers construct `RemoteShellProxy` with `includeStack` / `includeCause: true` on purpose: `onThrow` gets the stack, and the wrapper is what keeps it off the wire, so the spec exercises it over a real socket. Its `onThrow` records each pre-strip envelope on `startServer(...).thrown` instead of logging it, and the spec checks the raw `throw` frames through `page.on("websocket")`. Keep the two servers in step, and never drop the wrapper from a server that passes those options.
- TypeScript: [`tsconfig.json`](tsconfig.json)

### Important invariants

- **The Core owns every decision; the Shell owns only execution that cannot be delegated** (DOM lifecycle, attribute observation, remote transport setup). When adding a feature, first check whether it can live in `AiCore`.
- **Do not add a provider SDK as a dependency.** The design is to stay self-contained on `fetch` + `ReadableStream` + `SseParser` (see `keywords: ["no-provider-sdk"]` in [package.json](package.json)).
- **A tool declaration requires `AiRequestOptions.tools`; the registry only fills in the function body.** A model that calls a tool present in the registry but not declared on the request is refused (see the "Capability boundary" comment in `toolRegistry.ts`).
- **`AiMessage` is always deep-cloned via `cloneMessage` on read.** This prevents external mutation of history from corrupting internal state.
- **A forced `toolChoice` (`{ name }`) goes out on the first request of a `send()` only**; the later rounds of the tool loop use `followUpOptions`, which omits it. Do not send it on every round: the model then has to call the same tool again each time, and the loop always ends in `maxToolRoundtrips exceeded`. `"none"` must stay on every request, or the model gets the tools back.

### Send lifecycle: shapes that look redundant and are not

These came out of a review of 0.6.0's send lifecycle (2026-12). Each one closes a hole that the simpler shape had.

- **`abort()` takes the in-flight send's messages out of the history before it returns** (`_rollbackInFlight`). A new `send()` calls `abort()` and builds its request in the same synchronous stretch; with the rollback only in the aborted call's `catch`, the aborted prompt (or a tool call without a result) went out with the new request. The later rollback in the `catch` stays and finds nothing.
- **Every await in `_doSend` / `_fetchTurn` / `_processStream` goes through `untilAborted`, followed by a `signal.aborted` check.** A tool handler takes no signal, and a `fetch` or a body can ignore one; awaited bare, they hold an aborted send (`loading` true, its messages in the history) until they return. The check after the await covers the hop between the promise settling and the continuation running.
  - **Abort wins.** An aborted send adds nothing and sets no `error`, whatever the awaited call returned — also an HTTP error whose body was being read.
  - A handler that returns after the abort still dispatches `ai-agent:tool-call-completed` (every `requested` gets one). Do not pass handlers a signal as part of a fix; that is a separate feature.
- **Assigning `AiCore.messages` aborts the in-flight send, with no equality check.** The rollback finds this send's messages by object identity, so an assignment during a send — even of equal content — would leave the user message behind, and the answer would be appended to a history the caller replaced. A refused assignment (validation) aborts nothing.
- **A send reads with the provider and `providerOptions` captured when it started** (`SendCall`). Do not read `this._provider` / `this._providerOptions` in `_fetchTurn` / `_processStream`: a change during the send made the answer be parsed by another provider's rules, and gave later tool rounds other extra fields.
- **A stream is complete only if the provider reported its end: `done: true` on a chunk, or a `finishReason` on any chunk.** Neither means it was cut off, and the send fails with an `Error` named `AiStreamError`. A chunk with `AiStreamChunkResult.error` fails it the same way.
  - Do not require the end marker: OpenAI-compatible servers omit `[DONE]`. Do not make `GoogleProvider` return `done: true` on `finishReason`: the usage chunk follows it.
  - Keep `GoogleProvider._normalizeBlockReason`. A blocked prompt has no candidate and so no finish reason; without the mapping the refusal would be reported as a cut-off stream.
  - No `AiFinishReason` value for a cut-off stream: it is a failure, with the history rolled back.
- **`_doSend`'s catch calls `_flushContentNow()`**, so the last `ai-agent:content-changed` after an abort or failure carries what `content` holds.
- **A tool result for which `JSON.stringify` returns `undefined`** (a function, a symbol, `toJSON()` returning `undefined`) is thrown inside the handler's `try` and becomes `{ error }`, like a `BigInt`. `undefined` / `null` results stay `"null"`.
- **Local `el.error` is the newer of the element's own error and the Core's**, so it always equals the last `ai-agent:error`. `errorReportCount(core)` (a module-level counter in `AiCore.ts`, not exported from the barrels) orders the two; `Ai._showsOwnError` compares it with `_ownErrorAt`. Do not go back to "the element's error wins until `provider` is set again".
  - The `trigger` setter and `autoTrigger.ts` both report a rejected `send()` through `Ai._reportSendRejection`. It skips only an error `el.error` already shows (the pending `provider` failure that `send()` re-throws); every other rejection is reported, also a second one and one that arrives while an HTTP error is showing.
- **`trigger` counts the sends it started (`_triggeredSends`)** and falls back to `false` when the last one settles, not the first.
- **The few-shot seed is settled per element by `_seedSettled`, not by "the history is empty".** An applied seed, any accepted `el.messages = …` (`[]` included, before or after connect) and an accepted local `send()` settle it; nothing resets it. Seeding is tried in the connect microtask, at `DOMContentLoaded` when the document was still loading, and in `send()` right before `_core.send()` — the last two because a parser that reaches the tag after the definition connects the element before its children exist.
- **The `temperature` / `max-tokens` attributes are read by `numberAttribute`**: absent, empty or whitespace is `undefined`, anything else is `Number(value)`, so text that is not a number becomes `NaN` and `send()` rejects. Do not drop `NaN` in the getter (0.6.0 and earlier sent the request without the option). The property setters remove the attribute for `null` / `undefined`. Remote `send()` checks the two in the Shell with the Core's messages: otherwise a `NaN` would be refused by the wire validator with another error.
