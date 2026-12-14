# @csbc-dev/ai-agent

`@csbc-dev/ai-agent` is a headless AI inference component built on wc-bindable-protocol.

It is not a visual UI widget.
It is an **I/O node** that connects LLM inference to reactive state — with first-class streaming support.

- **input / command surface**: `prompt`, `trigger`, `model`, `provider`
- **output state surface**: `content`, `messages`, `usage`, `loading`, `streaming`, `error`

This means chat UIs and AI-powered features can be expressed declaratively, without writing fetch calls, SSE parsing, token management, or streaming glue code in your UI layer.

`@csbc-dev/ai-agent` follows the [CSBC (Core/Shell Bindable Component)](https://github.com/csbc-dev/arch/blob/main/README.md) architecture:

- **Core** (`AiCore`) handles provider abstraction, streaming, and conversation state
- **Shell** (`<ai-agent>`) is a thin, command-mediating browser surface: it exposes bindable state locally, forwards commands to the Core, and can proxy a remote Core over the wire
- frameworks and binding systems consume it through [wc-bindable-protocol](https://github.com/wc-bindable-protocol/wc-bindable-protocol)

In the taxonomy used by the CSBC architecture document, this is the **Case B1** shape: Core on the server in remote deployments, thin Shell in the browser, with the Shell acting as a command surface rather than a pure observation wrapper.

**No provider SDK required.** All providers are implemented with `fetch` + `ReadableStream` + SSE parsing. The only runtime dependencies are `@wc-bindable/core` and `@wc-bindable/remote`.

## Table of contents

- [Why this exists](#why-this-exists)
- [Install](#install)
- [Supported Providers](#supported-providers)
- [Quick Start](#quick-start)
- [State Surface vs Command Surface](#state-surface-vs-command-surface)
- [Architecture](#architecture)
- [Headless Usage (Core only)](#headless-usage-core-only)
- [Conversation History](#conversation-history)
- [Tool use](#tool-use)
- [Structured output](#structured-output)
- [Multimodal](#multimodal)
- [Abort](#abort)
- [Programmatic Usage](#programmatic-usage)
- [Input Validation](#input-validation)
- [Optional DOM Triggering](#optional-dom-triggering)
- [Elements](#elements)
- [wc-bindable-protocol](#wc-bindable-protocol)
- [Framework Integration](#framework-integration)
- [Remote Mode](#remote-mode)
- [Configuration](#configuration)
- [TypeScript Types](#typescript-types)
- [Provider Details](#provider-details)
- [Security](#security)
- [Error contract](#error-contract)
- [Design Notes](#design-notes)
- [License](#license)

## Why this exists

Building a chat UI requires significant plumbing:
HTTP requests to provider APIs, SSE stream parsing, content accumulation, token tracking, conversation history management, and abort handling.

`@csbc-dev/ai-agent` moves all of that into a reusable component and exposes the result as bindable state.

## Install

```bash
npm install @csbc-dev/ai-agent
```

No peer dependencies required.

## Supported Providers

| Provider | `provider` value | Default base URL | Model catalog |
|----------|-----------------|------------------|---------------|
| OpenAI | `"openai"` | `https://api.openai.com` | [platform.openai.com/docs/models](https://platform.openai.com/docs/models) |
| Anthropic | `"anthropic"` | `https://api.anthropic.com` | [docs.anthropic.com/en/docs/about-claude/models](https://docs.anthropic.com/en/docs/about-claude/models) |
| Azure OpenAI | `"azure-openai"` | (required via `base-url`) | [learn.microsoft.com/.../openai/concepts/models](https://learn.microsoft.com/en-us/azure/ai-services/openai/concepts/models) |
| Google (Gemini) | `"google"` | `https://generativelanguage.googleapis.com` | [ai.google.dev/gemini-api/docs/models](https://ai.google.dev/gemini-api/docs/models) |

`<ai-agent>` intentionally does **not** ship a default model per provider. Model identifiers drift faster than library releases, pricing tiers vary per account, and "latest" is not well-defined (e.g. `gpt-4o` vs `gpt-4.1` vs `o3` are different trade-offs, not versions of one thing). Pick the current model name from the catalog above for your target provider and set it via the `model` attribute or property.

OpenAI-compatible APIs (Ollama, vLLM, LiteLLM, etc.) work with `provider="openai"` and a custom `base-url`; consult each service's own model list (e.g. `ollama list`, your LiteLLM config) for valid `model` values.

## Quick Start

### Setup

Choose one of the following to register the custom elements:

```js
// Option A: Auto-register (side-effect import)
import "@csbc-dev/ai-agent/auto";

// Option B: Manual bootstrap
import { bootstrapAi } from "@csbc-dev/ai-agent";
bootstrapAi();
```

### 1. Backend proxy (recommended production pattern)

Point `base-url` at your own endpoint. `<ai-agent>` issues requests via the browser's standard `fetch`, so cookie/session credentials flow automatically — the proxy validates the user, injects the server-side API key, and forwards to the provider. **No API key in the browser, no custom auth header wiring.**

```html
<ai-agent
  provider="openai"
  model="gpt-4o"
  base-url="/api/ai">
</ai-agent>
```

This is the baseline shape used by the rest of the examples in this section and fits cleanly on top of existing HTTP proxy / API-gateway infrastructure. **If you are building the backend from scratch**, compare against [Remote Mode](#remote-mode) — the server-side implementation is often smaller there because `AiCore` provides provider abstraction, SSE parsing, and abort propagation out of the box.

### 2. Non-streaming request

Add `no-stream` to disable streaming and receive the complete response at once:

```html
<ai-agent
  provider="openai"
  model="gpt-4o"
  base-url="/api/ai"
  no-stream>
</ai-agent>
```

### 3. Anthropic provider

```html
<ai-agent
  provider="anthropic"
  model="claude-sonnet-4-20250514"
  base-url="/api/anthropic"
  max-tokens="4096">
  <ai-message kind="system">You are a concise coding assistant.</ai-message>
</ai-agent>
```

Anthropic's system message format is handled automatically — the provider extracts system messages and places them in the top-level `system` field.

**The proxy must not pass the browser's `Origin` header on to Anthropic.** Anthropic treats a request that carries `Origin` as a browser request and answers `401` (`CORS requests must set 'anthropic-dangerous-direct-browser-access' header`), even though the proxy added a valid key. A proxy that copies the incoming headers upstream runs into this. Build the upstream headers in the proxy (`content-type`, `anthropic-version`, `x-api-key`), or drop `Origin`.

Newer Claude models also refuse some request options (`temperature`, `toolChoice: { name }`). See [Provider Details → Anthropic](#anthropic).

### 4. Local model via Ollama

```html
<ai-agent
  provider="openai"
  model="llama3"
  base-url="http://localhost:11434">
</ai-agent>
```

Any OpenAI-compatible API works by setting `base-url`.

### 5. Azure OpenAI

```html
<ai-agent
  provider="azure-openai"
  model="gpt-4o"
  base-url="/api/azure"
  api-version="2024-02-01">
</ai-agent>
```

The URL is constructed as `{base-url}/openai/deployments/{model}/chat/completions?api-version={api-version}`. In production, `base-url` points to your proxy, which forwards to `https://<resource>.openai.azure.com` with the server-held `api-key`. For local development only, you can point directly at the Azure resource and set `api-key="..."` — the same DOM-exposure caveat as any other provider applies.

### 6. Google (Gemini)

```html
<ai-agent
  provider="google"
  model="gemini-2.5-flash"
  base-url="/api/gemini">
  <ai-message kind="system">You are a concise coding assistant.</ai-message>
</ai-agent>
```

System messages are extracted and placed in the top-level `systemInstruction` field. The assistant turn uses the role `model` on the wire — `<ai-agent>` translates to/from `assistant` automatically so `messages` state stays consistent with the other providers. Multimodal image input works on Gemini too, but **only for `data:` URLs** (base64 encoded); http(s) URLs are rejected at request-building time with a clear error because Gemini's `inlineData` requires inline bytes. See [Multimodal](#multimodal) for details. Audio and video parts are not yet exposed through `AiMessage`.

### 7. Tool use (function calling)

Declare tools as JS objects with a `handler` function; `<ai-agent>` / `AiCore` runs the tool-use loop automatically — each assistant turn that requests a tool gets its handler invoked, results are appended to history, and the loop continues until the model stops requesting tools or `maxToolRoundtrips` is reached.

```html
<ai-agent id="chat" provider="openai" model="gpt-4o" base-url="/api/ai"></ai-agent>
<script type="module">
  const el = document.getElementById("chat");
  el.tools = [{
    name: "get_weather",
    description: "Get the current weather for a location.",
    parameters: {
      type: "object",
      properties: { location: { type: "string" } },
      required: ["location"],
    },
    handler: async ({ location }) => fetchWeather(location),   // returns {temp, unit}
  }];
  el.prompt = "What's the weather in Tokyo?";
  const reply = await el.send();
</script>
```

- Supported providers: OpenAI / Azure OpenAI / Anthropic / Google (Gemini). All four translate between the unified `AiTool` shape and each provider's own tool-use wire format.
- Handlers may return any JSON-serializable value. Strings are passed through; everything else is `JSON.stringify`ed into the tool message content.
- Errors thrown from a handler are captured into the tool message so the model can recover (the loop does not reject on handler failure).
- Parallel tool calls in a single turn are executed via `Promise.all` and appended to history in the order the provider reported them.
- See [Tool use](#tool-use) below for `toolChoice`, `maxToolRoundtrips`, event surface, and remote-mode `registerTool` patterns.

### 8. Structured output (JSON Schema)

Constrain the final assistant response to a JSON object matching a given schema. Each provider gets the schema in its own field: `response_format` (OpenAI / Azure), `responseSchema` (Google), `output_config.format` (Anthropic).

```html
<ai-agent id="review" provider="openai" model="gpt-4o" base-url="/api/ai"></ai-agent>
<script type="module">
  const el = document.getElementById("review");
  el.responseSchema = {
    type: "object",
    properties: {
      rating: { type: "integer", minimum: 1, maximum: 5 },
      summary: { type: "string" },
    },
    required: ["rating", "summary"],
    additionalProperties: false,
  };
  el.prompt = "Review the pizza I just had. It was amazing.";
  const json = await el.send();          // JSON-stringified object
  const review = JSON.parse(json);
  console.log(review);                   // { rating: 5, summary: "..." }
</script>
```

`responseSchema` is mutually exclusive with `tools` in a single `send()` call (the library throws synchronously if both are set). The schema goes to the provider unchanged, and each provider accepts a different subset of JSON Schema. Anthropic, for one, answers the schema above with a `400` because of `minimum` / `maximum`; state the range in a `description` there. See [Structured output](#structured-output) for full details.

### 9. Multimodal input (text + image)

Pass an `AiContentPart[]` array as the prompt to include images alongside text. Supported on OpenAI / Azure OpenAI / Anthropic / Google (Gemini).

```html
<ai-agent id="vision" provider="openai" model="gpt-4o" base-url="/api/ai"></ai-agent>
<script type="module">
  const el = document.getElementById("vision");
  el.prompt = [
    { type: "text", text: "What's in this image?" },
    { type: "image", url: "https://example.com/cat.jpg" },
    // Or a data: URL for inline-encoded images:
    // { type: "image", url: "data:image/png;base64,iVBORw0KG..." },
  ];
  const reply = await el.send();
</script>
```

- Each part is either `{ type: "text", text }` or `{ type: "image", url, mediaType? }`.
- **Google (Gemini) accepts data: URLs only** — http(s) URLs throw synchronously at request-building time with a clear error. Fetch + base64-encode client-side before passing.
- OpenAI / Anthropic accept both http(s) and data: URLs.
- Only user messages carry array content on the wire. Assistant / system / tool messages with array content are flattened to concatenated text parts.
- See [Multimodal](#multimodal) below for the full provider mapping.

### 10. Development-only: API key on the element

For local prototyping you can put the key directly on the element. It is visible in the DOM, the network panel, and any framework state bound to the element. **Never ship this shape to production** — switch to section 1 (backend proxy) or [Remote Mode](#remote-mode) before deploying:

```html
<ai-agent
  provider="openai"
  model="gpt-4o"
  api-key="sk-...">
</ai-agent>
```

**Anthropic needs one more header from a page.** `api.anthropic.com` answers a browser's CORS preflight only when the request carries `anthropic-dangerous-direct-browser-access: true`. The provider adds that header for exactly this shape, so that the request reaches the API with `provider="anthropic"` too. All three conditions must hold: the code runs in a page, an `api-key` is set, and the request goes to the official endpoint (`base-url` unset, or set to `https://api.anthropic.com`). The header is not sent through a proxy (any other `base-url`), without a key, or by `AiCore` on a server.

Versions up to 0.4.0 never sent it. There this shape ends in a CORS block with Anthropic: `send()` resolves `null`, `el.error` is a `TypeError` (`Failed to fetch` in Chromium), and the console shows the CORS message.

## State Surface vs Command Surface

`<ai-agent>` exposes two different kinds of properties.

### Output state (bindable async state)

These properties represent the current inference state and are the main CSBC surface:

| Property | Type | Description |
|----------|------|-------------|
| `content` | `string` | Current response text. **Updates on every streaming chunk** (~60fps via rAF batching) |
| `messages` | `AiMessage[]` | Full conversation history (user + assistant). Updated on send and completion. Stored assistant entries carry a normalized `finishReason` (`"stop" \| "length" \| "tool_use" \| "safety" \| "other"`) — see [Error contract §Safety refusals](#safety-refusals-are-not-errors). |
| `usage` | `AiUsage \| null` | Token usage `{ promptTokens, completionTokens, totalTokens }`, summed over the provider calls of one `send()`. `promptTokens` is the whole input, the cached part included; `cacheReadTokens` / `cacheCreationTokens` say how much of it went through the prompt cache, when the provider reports that — see [Usage and the prompt cache](#usage-and-the-prompt-cache). |
| `finishReason` | `AiFinishReason \| null` | Why the answer of the last completed `send()` ended: `"stop"`, `"length"` (cut off at the token limit — **not an error**, `error` stays `null`), `"safety"`, `"tool_use"` or `"other"`. `null` while a `send()` is running, after an aborted or failed one, and when the provider reported no reason. See [Reading why an answer ended](#reading-why-an-answer-ended). |
| `loading` | `boolean` | `true` from send to completion or error |
| `streaming` | `boolean` | `true` from stream start (after HTTP response headers) to stream completion. Stays `false` for the entire call when `no-stream` is set. |
| `error` | `AiHttpError \| Error \| null` | Error info. See [Error contract](#error-contract) for which failure classes surface here vs. via synchronous throw vs. via tool-message payload. |

### Input / command surface

These properties control inference execution:

| Property | Type | Description |
|----------|------|-------------|
| `provider` | `"openai" \| "anthropic" \| "azure-openai" \| "google"` | Provider selection |
| `model` | `string` | Model name (or Azure deployment name) |
| `base-url` | `string` | API endpoint (for proxies, local models, Azure) |
| `api-key` | `string` | API key (development only — use a backend proxy in production) |
| `system` | `string` | System message (shortcut, attribute) |
| `prompt` | `string \| AiContentPart[]` | User input — string for text, array for multimodal (text + image). JS property. See [Multimodal](#multimodal). |
| `trigger` | `boolean` | One-way send trigger: writing `true` calls `send()`; it reads `true` until that `send()` has settled. Writing `false` does nothing (use `abort()` to stop). |
| `no-stream` | `boolean` | Disable streaming |
| `temperature` | `number` | Generation temperature. Newer Claude models refuse it, see [Anthropic](#anthropic). |
| `max-tokens` | `number` | Maximum output tokens |
| `api-version` | `string` | Azure OpenAI API version (default `2024-02-01`) |
| `tools` | `AiTool[] \| null` | Tool declarations for the next `send()`. JS property only (handlers are functions). See [Tool use](#tool-use). |
| `toolChoice` | `"auto" \| "none" \| { name }` | Force the model's tool-use mode. JS property only. |
| `maxToolRoundtrips` | `number` | Upper bound on consecutive tool-use rounds (default 10). JS property only. |
| `responseSchema` | `Record<string, any> \| null` | JSON Schema for structured output. JS property only. Mutually exclusive with `tools`. See [Structured output](#structured-output). |
| `responseSchemaName` | `string` | Name tag forwarded to providers that accept it (default `"response"`). JS property only. |
| `providerOptions` | `AiProviderOptions \| null` | Request fields of one provider that have no option here (Anthropic `thinking`, a beta header, …). JS property only, local mode only. See [Provider-specific request fields](#provider-specific-request-fields-provideroptions). |

**Which of these a binding system can set.** `Ai.wcBindable.inputs` declares what one request asks for: `provider`, `messages`, `prompt`, `trigger`, `model`, `system`, `stream`, `temperature`, `maxTokens`, `tools`, `toolChoice`, `maxToolRoundtrips`, `responseSchema` and `responseSchemaName`. `trigger` is also a property, so a store sees it fall back to `false`. Where and how the request goes stays in markup and is not declared: `api-key` (development only; a key must not sit in page state), `forward-credentials`, `base-url`, `api-version` and `stream-options`. `providerOptions` is not declared either: it reaches the provider request itself, and it has no effect in remote mode. Binding systems that check the declaration refuse an undeclared member: `@wcstack/state` 1.21 and later fails the whole `<wcs-state>` on one (`[wcs/tag-member-unknown]`), and never writes a member declared only as a property. Set those from script, or as attributes.

## Architecture

`@csbc-dev/ai-agent` follows the CSBC architecture.

### Core: `AiCore`

`AiCore` is a pure `EventTarget` class.
It contains:

- provider-agnostic HTTP execution
- SSE stream parsing and content accumulation
- rAF-batched content event emission (~60fps)
- conversation history management
- abort control
- `wc-bindable-protocol` declaration

### Shell: `<ai-agent>`

`<ai-agent>` is a thin `HTMLElement` wrapper around `AiCore`.
It adds:

- attribute / property mapping
- DOM lifecycle integration
- child element collection (`<ai-message>`)
- declarative execution helpers such as `trigger`

### Providers

Providers implement the `IAiProvider` interface, translating between the unified internal format and each API's specific request/response shapes:

```typescript
interface IAiProvider {
  buildRequest(messages: AiMessage[], options: AiRequestOptions): {
    url: string;
    headers: Record<string, string>;
    body: string;
  };
  parseResponse(data: any): {
    content: string;
    toolCalls?: AiToolCall[];   // populated when the model requested tool use
    usage?: AiUsage;
  };
  parseStreamChunk(event: string | undefined, data: string): {
    delta?: string;
    usage?: Partial<AiUsage>;
    toolCallDeltas?: AiToolCallDelta[];   // accumulated by AiCore across chunks
    finishReason?: AiFinishReason;        // on the chunk that says why the turn ended
    error?: { type?: string; message: string };   // the provider reported a failure inside the stream
    done: boolean;                        // true on the end-of-stream marker
  } | null;
}
```

Tool use, structured output, and multimodal input all flow through the same three methods — `buildRequest` reads the extra `AiRequestOptions` fields (`tools`, `toolChoice`, `responseSchema`, array `content` on user messages), `parseResponse` / `parseStreamChunk` emit `toolCalls` / `toolCallDeltas` when the provider returned them. Custom providers that only need plain text can leave the optional fields undefined.

**A stream must report its end.** `AiCore` takes a stream as complete when the provider said so: a chunk with `done: true` (OpenAI's `[DONE]`, Anthropic's `message_stop`), or a `finishReason` on any chunk (Gemini has no end marker, and OpenAI-compatible servers that never send `[DONE]` still send `finish_reason`). A stream that closes with neither was cut off, and the `send()` fails. A chunk with `error` fails it too. See [Failures inside a stream](#failures-inside-a-stream). A custom provider therefore returns `done: true` or a `finishReason` at least once per stream.

**The provider is fixed when `send()` starts.** A `send()` reads its whole answer, every round of a tool-use loop included, with the provider and the `providerOptions` that were set when it was called. Changing either while it runs takes effect from the next `send()` and does not stop the running one.

`AzureOpenAiProvider` extends `OpenAiProvider`, overriding only `buildRequest` for Azure-specific URL and header construction.

### Target injection

The Core dispatches events directly on the Shell via **target injection**, so no event re-dispatch is needed.

### Streaming pipeline

```
fetch → ReadableStream → TextDecoder → SseParser → Provider.parseStreamChunk
                                                          ↓
                                               content accumulation
                                                          ↓
                                              rAF batching (~60fps)
                                                          ↓
                                         ai-agent:content-changed event
                                                          ↓
                                         wc-bindable-protocol binding
```

How the stream is read:

- **A response that is not `text/event-stream` is read as one JSON body**, even when streaming was asked for (a proxy that buffers, a server without streaming support). `streaming` stays `false` and `content` arrives in one piece.
- **Lines may end in CRLF, LF or a lone CR.**
- **An event the provider cannot parse is skipped** and the stream goes on. In development a `Failed to parse stream chunk` warning names it.
- **`send()` returns at the end marker.** It does not wait for the server to close the connection (some OpenAI-compatible servers keep it open after `[DONE]`); the rest of the body is cancelled.
- **A stream that fails or is cut off is a failed `send()`**, not a short answer. See [Failures inside a stream](#failures-inside-a-stream).

## Headless Usage (Core only)

`AiCore` can be used without the Shell element. In Node (or any runtime without a DOM), import it from `@csbc-dev/ai-agent/server`: the default entry also defines the custom elements, which extend `HTMLElement`, so loading it there throws `ReferenceError: HTMLElement is not defined`.

```typescript
import { AiCore } from "@csbc-dev/ai-agent/server";
import { bind } from "@wc-bindable/core";

const core = new AiCore();
core.provider = "openai";

const unbind = bind(core, (name, value) => {
  if (name === "content") process.stdout.write(value);
});

await core.send("Explain quantum computing in one paragraph.", {
  model: "gpt-4o",
  baseUrl: "/api/ai",
});

console.log("\n---");
console.log("Tokens:", core.usage);
console.log("History:", core.messages);

unbind();
```

`core.error` is `AiHttpError | AiSerializedError | null`. A non-HTTP failure (network error, `maxToolRoundtrips` exceeded, a provider `buildRequest` throw, …) is stored as a frozen plain object `{ name, message }` — **not** an `Error` instance — so the Core's state can cross `@wc-bindable/remote` (see [Values sent over the wire](#values-sent-over-the-wire-jsonvalue)). Branch on `"status" in error` (HTTP) and `error.name` / `error.message`, not on `instanceof Error`. The original `name` (`"TypeError"`, `"SyntaxError"`, …) is preserved. The snapshot has no `stack`: in a remote setup it is what the browser receives, and a server-side stack trace (internal paths, dependency layout) is not sent across that boundary ([SPEC-extensions.md § Error envelope](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC-extensions.md#error-envelope), security note on `stack`). Read the stack from `core.originalError` (below). A thrown value that is neither an `Error` nor HTTP-shaped is stored the same way: an object with a string `message` (a plain `{ code, message }`, a `{ name, message }` from another realm) keeps that `message`, and its `name` when that is a non-empty string (`"Error"` otherwise); any other value becomes `String(value)`, or `"<unstringifiable thrown value>"` when `String()` itself throws (`Object.create(null)`, …). An HTTP failure is likewise always a fresh plain `AiHttpError` `{ status, statusText, body, retryAfter? }`: a thrown value that is not an `Error` but carries a finite numeric `status` and a `statusText` — a `Response`, an HTTP-error class that does not extend `Error`, a custom provider's object — is projected onto those fields (a non-string `statusText` / `body` becomes `""`, so a `Response`'s unread body stream is not kept; `retryAfter` is kept only as a non-negative number; everything else is dropped) instead of being stored as is.

The exception behind `core.error` stays available in-process as `core.originalError` (`Error | null`): the thrown `Error` instance itself (class, `stack`, `cause`, extra fields), or for an HTTP failure an `Error` named `"AiHttpError"` whose `cause` is the original value. For any other thrown value it is the `Error` the Core built in its place (same `name` / `message` as `core.error`, no `cause`). It is set before `ai-agent:error` fires and is `null` whenever `error` is. It is not part of the bindable surface. See [Logging the original exception](#logging-the-original-exception-coreoriginalerror).

> **Breaking change (`@wc-bindable` 0.10 upgrade).** `AiCore.error` and the `detail` of the Core's `ai-agent:error` event used to be an `Error` (an internal subclass carrying `toJSON`). They are now the plain `AiSerializedError` snapshot, because `@wc-bindable/remote` 0.10 drops any property value that is not a strict `JsonValue` — with the old shape a remote client's `error` stayed `null` for every non-HTTP failure. The element surface is unchanged: `el.error` and values delivered by `bind()` / framework adapters on `<ai-agent>` are still `Error` instances in local and remote mode. The one element-level difference is a raw `addEventListener("ai-agent:error", …)` on a **local-mode** element, whose `event.detail` is now the plain snapshot (it is dispatched by the Core); read `el.error` there if you need the `Error`.

> **Breaking change: the server's `stack` is no longer sent to the browser.** `AiSerializedError` was `{ name, message, stack? }`; it is now `{ name, message }`, so `core.error` — and with it every `sync` / `update` of `error` — no longer carries the stack trace. This follows the security note on `stack` in [SPEC-extensions.md § Error envelope](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC-extensions.md#error-envelope) (producers SHOULD omit it across an untrusted boundary by default), as `@csbc-dev/s3-uploader`, `@csbc-dev/feature-flags` and `@csbc-dev/ami-voice` already do. What changes for you:
>
> - **Server code** that read `core.error.stack` reads `core.originalError.stack` instead. In TypeScript, `AiSerializedError` no longer has a `stack` member.
> - **Remote mode:** `el.error.stack` — and the `stack` of the `Error` that `bind()` / framework adapters receive — is no longer the server's stack trace. It is the stack of the browser code that rebuilt the `Error`, so do not use it to locate the failure; log `core.originalError` on the server ([Logging the original exception](#logging-the-original-exception-coreoriginalerror)). `name` and `message` are unchanged. A server still running an earlier version may keep sending a `stack` field; `<ai-agent>` ignores it.
> - **Local mode:** `el.error.stack` is unchanged — still the stack of the original exception, because the Core runs in the same page and nothing crosses a network boundary. Only the raw `event.detail` of a local element's `ai-agent:error` (the Core's snapshot) loses its `stack` field.
>
> This covers `error` — every failure the Core records. A remote `send()` that is *rejected* instead (the server's `AiCore.send()` refusing its arguments, see [Error contract](#error-contract)), and a refused `provider` / `messages` assignment, reach the browser as the `throw` reply `RemoteShellProxy` builds from the thrown `Error`. That envelope is built by the remote layer. Since `@wc-bindable/remote` 0.11 it carries only the error's `name`, `message` and `code` unless the shell is constructed with `includeStack` / `includeCause: true` (0.10 always added the `stack` and the `cause` chain, [wc-bindable-protocol#38](https://github.com/wc-bindable-protocol/wc-bindable-protocol/issues/38)). [`withoutThrowInternals`](#keeping-server-stack-traces-out-of-throw-replies-withoutthrowinternals) from `@csbc-dev/ai-agent/server` removes both from every `throw` reply whatever the shell's options say: the browser's rejection carries the server's `name`, `message` and `code`, and a `stack` of its own.
>
> Also changed: a thrown object that is not an `Error` and has a string `message` (and no `status` / `statusText`) now keeps that `message` — and its `name` — in `core.error`, `core.originalError` and `el.error`; it used to read `"[object Object]"`. A thrown value that cannot be converted to a string no longer makes `send()` reject with the conversion's `TypeError` and leaves `loading` stuck at `true`: it is recorded as an `Error` with the message `"<unstringifiable thrown value>"`, like any other failure. A tool handler that throws is reported to the model by the same rules (see [Error handling within the loop](#error-handling-within-the-loop)): the tool message `{ "error": … }` holds such an object's `message` instead of `"[object Object]"`, and a value `String()` rejects becomes `"<unstringifiable thrown value>"` there — it used to end the whole `send()` with the conversion's `TypeError` on `error` instead of reaching the model.

Request fields of one provider that have no option (Anthropic `thinking`, a beta header, …) are set on the Core as `core.providerOptions`; see [Provider-specific request fields](#provider-specific-request-fields-provideroptions).

### Custom provider

```typescript
import { AiCore } from "@csbc-dev/ai-agent";

const core = new AiCore();
core.provider = {
  name: "my-llm",   // optional: the key of this provider's entry in core.providerOptions
  buildRequest(messages, options) {
    return {
      url: `${options.baseUrl}/v1/generate`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: messages.at(-1)?.content, model: options.model }),
    };
  },
  parseResponse(data) {
    return { content: data.text };
  },
  parseStreamChunk(_event, data) {
    // The stream must report its end: `done: true` here, or a `finishReason`.
    if (data === "[DONE]") return { done: true };
    try {
      const parsed = JSON.parse(data);
      // A failure the server reports after it answered 200.
      if (parsed.error) return { error: { message: String(parsed.error) }, done: true };
      return { delta: parsed.token, done: false };
    } catch { return null; }
  },
};
```

## Conversation History

`AiCore` owns the conversation history. Each `send()` call:

1. appends `{ role: "user", content: prompt }` to messages
2. on success, appends `{ role: "assistant", content }` to messages
3. on error or abort, removes what it appended (keeps history clean for retry)

Read and write the history via the `messages` property:

```javascript
const aiEl = document.querySelector("ai-agent");

// Read history
console.log(aiEl.messages);

// Clear history
aiEl.messages = [];

// Restore from saved state
aiEl.messages = savedMessages;
```

**Assigning `messages` while a `send()` runs aborts that `send()`.** The assigned value is the history from then on: the running call resolves to `null`, adds nothing to it and sets no `error`, like any [abort](#abort). This holds for every assignment, also one that writes back the value just read (`el.messages = el.messages`), so do not echo `messages` back into the element while it is loading. A refused assignment (a malformed message) aborts nothing. A state store bound to `messages` is fine as long as it writes only when its own value changes; `@wcstack/state` does.

Versions up to 0.6.0 let the request go on, and its answer was appended to the newly assigned history: clearing a conversation during a send left a lone assistant message behind.

## Tool use

`AiCore.send()` runs a tool-use loop automatically: for each assistant turn that emits tool calls, matching handlers are invoked in parallel, their results are appended to history as `{ role: "tool", content, toolCallId }` messages, and another round-trip to the provider follows. The loop terminates when the model stops requesting tools or `maxToolRoundtrips` is hit.

### `AiTool` shape

```ts
interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, any>;   // JSON Schema
  handler?: (args: any) => unknown | Promise<unknown>;
}
```

`handler` is optional so remote deployments can pass tool declarations over the wire (handlers are not serializable). When absent, `AiCore` looks up the handler in the process-wide registry populated via `registerTool()` — see [Remote Mode](#remote-mode) below.

### Request options

| Option | Type | Default | Description |
|---|---|---|---|
| `tools` | `AiTool[]` | `undefined` | Tool declarations for this invocation. |
| `toolChoice` | `"auto" \| "none" \| { name: string }` | provider default | `"auto"` leaves the choice to the model, `"none"` forbids tool calls (the answer can then be empty, see below), `{ name }` forces that tool on the first request (see below). Some Claude models refuse `{ name }`, see [Anthropic](#anthropic). |
| `maxToolRoundtrips` | `number` | `10` | Upper bound on consecutive tool-use rounds before the loop errors out. `0` disables tool use entirely — `tools` and `toolChoice` are stripped from the provider request, so a compliant model never sees the tool catalog and `send()` returns a plain assistant response in one round. If a non-compliant provider emits `tool_calls` regardless, those are dropped from the stored assistant message and the turn is still treated as terminal (no handler is invoked, no `maxToolRoundtrips exceeded` error). |

`maxToolRoundtrips` exceeded throws an Error which is surfaced via `el.error` (in remote mode too) and rolls back the messages pushed by this `send()` call.

**A forced `toolChoice` holds for the first request only.** `{ name }` makes the model call that tool on the first request of a `send()`. Once the tool's result is in the history, the following requests of the loop carry no `toolChoice` (the provider's default, `"auto"`), so the model reads the result and answers, or asks for another tool. `"auto"` and `"none"` are sent on every request. The forced tool is guaranteed to be called, not to be the only one: a model may ask for other tools in the same turn.

Versions up to 0.4.2 repeated the forced choice on every round. The model then had to call the tool again each time, and `send()` always ended in `maxToolRoundtrips exceeded`.

**`"none"` can end in an empty answer.** When the prompt calls for a tool and `toolChoice: "none"` forbids it, some Claude models answer with nothing: `send()` resolves to `""`, `finishReason` is `"stop"`, `error` stays `null`, and the history gets an assistant message with empty content. That is the API's own answer (an empty `content` array, one output token), not a failed request, and the conversation can go on after it. Checked against the API on 2026-12-06 with a weather tool and "What is the weather in Tokyo?": Haiku 5.5 and Opus 5.5 answered empty on every try, Sonnet 4.6 on some. To get a text answer for such a request, do not send the tools at all: with `maxToolRoundtrips: 0` the same three models answered in text.

### Event surface

Tool-use events are dispatched on the element but are **not** part of the `wc-bindable-protocol` surface (they are notifications, not state). Listen with `addEventListener`:

| Event | `detail` | Fires |
|---|---|---|
| `ai-agent:tool-call-requested` | `{ toolCall: { id, name, arguments } }` | Before handler invocation. Useful for "Looking up weather..." UI indicators. |
| `ai-agent:tool-call-completed` | `{ toolCall, result }` on success, `{ toolCall, error }` on failure / unknown tool | After handler resolves or throws. Every `requested` gets exactly one `completed`, also when the `send()` was aborted while the handler ran (its result is then dropped). |

### Error handling within the loop

- **Handler throws.** Captured into the tool message content as `{ error: "<message>" }` JSON. The model receives this and typically recovers on the next turn. No rejection bubbles out of `send()`, and `el.error` is not set, whatever the handler throws. `<message>` follows the rules `error` applies to a failure of `send()` itself ([Headless Usage](#headless-usage-core-only)): an `Error`'s `message`; `HTTP <status> <statusText>` for a value with a finite numeric `status` and a `statusText` (a thrown `Response`, …); the `message` of any other object that has a string one (a plain `{ code, message }`); otherwise `String(value)`, or `"<unstringifiable thrown value>"` when `String()` throws. The `error` of the `ai-agent:tool-call-completed` detail is the same string.
- **Handler result.** A string is passed to the model as is; any other value goes through `JSON.stringify` (`undefined` and `null` become `"null"`). A value it throws on (a `BigInt`, a cycle) or has no text for (a function, a symbol, an object whose `toJSON()` returns `undefined`) is a failed call, like a throw: the tool message is `{ error: "<message>" }` and the loop continues. Versions up to 0.6.0 ended the whole `send()` on `error` for a function or a symbol.
- **Unknown tool name, or no handler.** Same treatment — tool message carries an `error` payload, the loop continues. The payload tells the two apart: a name that was not declared on this `send()` (`… is not defined on this send() invocation.`), or a declared tool whose handler is nowhere to be found — not on the `tools` entry, not in the Core's registry, not in the process registry (`… has no handler …`). A missing handler is not checked before the request goes out.
- **Arguments that are not valid JSON.** The handler is not called. The parse error becomes the tool message's `{ error }`, and the loop continues, so the model can send the call again. Arguments cut off because the stream itself was cut off never get this far: that `send()` fails (see [Failures inside a stream](#failures-inside-a-stream)).
- **`maxToolRoundtrips` exceeded.** `send()` resolves to `null`, `el.error` is set to an `Error`, and the messages pushed by this call are rolled back. Subsequent calls start fresh.
- **Abort.** `abort()` ends the `send()` at once, also while a tool handler is running, and rolls back this send's messages. It does not wait for the handler, and it does not stop it: a handler gets no abort signal and runs to its end, where its result is dropped (its `ai-agent:tool-call-completed` still fires). The same holds for the other two things that abort a `send()`: a new `send()`, and assigning `messages`. Versions up to 0.6.0 held the aborted `send()` — `loading` still `true`, its messages still in the history — until the handler returned, so a handler that never returned left the element stuck and a later `send()` carried a tool call without a result.

### `content` state across tool-use rounds

Each tool-use round resets `content` to `""` and streams the new assistant turn into it, so `content` only ever reflects the **current** round's text. Prior-round text lives in `messages` as `{ role: "assistant", content, toolCalls }` entries; consume `messages` if you need to render the full running transcript. At `send()` resolution `content` holds the final (terminal) assistant turn — tool-calling intermediary turns are only visible through `messages`.

### Handler reentrance

Tool handlers must **not** call `el.send()` / `core.send()` on the same instance. A new `send()` call aborts the in-flight request (same rule as everywhere else in the API), which on the same instance would tear down the very tool-use loop awaiting the handler's return. Use a **separate** `AiCore` / `<ai-agent>` for nested inference from within a handler; plain `fetch` / non-AI work inside a handler is fine.

### `AiToolCall.arguments` is the raw JSON string

The unified `AiToolCall` shape preserves the wire JSON string (same as OpenAI's `tool_calls[].function.arguments`) rather than a parsed object, so the value is stable across providers and re-serializable. **The tool handler always receives parsed `args`** — the library calls `JSON.parse` before invoking the handler — but if you read `el.messages[*].toolCalls` directly (logging, audit), call `JSON.parse(toolCall.arguments)` yourself.

### Why streaming differs between tool use and structured output

Tool-call arguments are accumulated across `input_json_delta` / incremental `tool_calls` deltas and **parsed once** at the end of the turn, so a consumer never sees a partial argument string. Structured output is the answer itself: it is rendered into `content` chunk-by-chunk, and on every provider the intermediate buffer is **invalid JSON** (`{"rating": 5, "summa...`). Parse it only once the stream has ended (see [Structured output §Constraints](#constraints)).

### Provider wire formats

| Provider | Request | Response | Role for tool results |
|---|---|---|---|
| OpenAI / Azure | `tools: [{ type: "function", function: { name, description, parameters } }]` | `choices[0].message.tool_calls[]`; stream deltas under `choices[0].delta.tool_calls[].function.arguments` accumulated by index | `"tool"` with `tool_call_id` |
| Anthropic | `tools: [{ name, description, input_schema }]` | `content[].type === "tool_use"`; stream via `content_block_start` (id, name) + `input_json_delta` (partial args) | `"user"` wrapping a `tool_result` content block with `tool_use_id` |
| Google (Gemini) | `tools: [{ functionDeclarations: [{ name, description, parameters }] }]` | `parts[].functionCall: { name, args[, id] }` — server-supplied `id` (Vertex / newer v1beta) is preserved; when absent, synthesized as `gemini:<name>:<counter>` which is kept internal and never echoed on the wire | `"user"` with `functionResponse: { name, response[, id] }` (Gemini's `Content.role` is `"user" \| "model"`; the function-calling multi-turn spec places `functionResponse` on a user-role Content) |

## Structured output

Pass a JSON Schema via `AiRequestOptions.responseSchema` (or `el.responseSchema`) to constrain the final assistant response to a structured object. `send()` still resolves to a `string` — that string is the JSON-stringified object, so consumers call `JSON.parse()` themselves (no Zod or schema validator is bundled).

### Options

| Option | Type | Description |
|---|---|---|
| `responseSchema` | `Record<string, any>` | JSON Schema object. Must be a plain object, not array or primitive. |
| `responseSchemaName` | `string` | Name forwarded to providers that accept it (OpenAI's `json_schema.name`). Defaults to `"response"`. |

### Provider wire formats

| Provider | Wire representation |
|---|---|
| OpenAI / Azure | `response_format: { type: "json_schema", json_schema: { name, schema, strict: true } }` |
| Google (Gemini) | `generationConfig.responseMimeType: "application/json"` + `generationConfig.responseSchema` |
| Anthropic | `output_config: { format: { type: "json_schema", schema } }`. The JSON comes back as ordinary text blocks (`text_delta` when streaming). `responseSchemaName` is not sent. |

### Constraints

- **Mutually exclusive with `tools`.** Both set → synchronous throw. Use either structured output *or* tool use in a single turn, not both. (Tool handlers returning schema-shaped objects cover the multi-step case.)
- **`responseSchema` must be a plain object.** Arrays, strings, or null throw synchronously.
- **Streaming semantics.** Streaming works as usual on every provider — text deltas arrive as normal, the accumulated content is valid JSON at stream end (unless the answer was cut off, see below).
- **Intermediate `content` during streaming is NOT valid JSON.** Bindings that observe `content` on every delta will see fragments like `{"rating": 5, "summa` and must **not** call `JSON.parse()` until `streaming` transitions back to `false` (or `loading`, whichever you prefer) — only then is the accumulated buffer a complete JSON document. For UI that shows raw JSON streaming in, render as text until done; for UI that shows typed fields, wait for completion before parsing.
- **No schema validation.** The library does not validate the returned content against `responseSchema`. Providers enforce it on their side; if they return invalid JSON, `JSON.parse()` will throw in your code. Pair with a validator (Zod, Ajv, etc.) if you need defensive parsing.
- **A cut-off answer is not a JSON document.** When the answer ends at `maxTokens`, the text stops mid-document and `JSON.parse()` throws, while `el.error` stays `null`. `finishReason === "length"` is the signal: read it before parsing.
- **Cross-provider schema portability is not guaranteed.** Each provider enforces a different subset of JSON Schema:
  - **OpenAI / Azure** always send `strict: true`. In strict mode, every property must appear in `required`, `additionalProperties: false` is mandatory at every level, and features like `$ref`, `oneOf`, `anyOf`, `allOf`, `pattern`, and `format` are either forbidden or ignored. A schema that works without `strict` may return `400` here.
  - **Google (Gemini)** accepts an OpenAPI 3.0 schema subset — `$ref`, `oneOf`, and some numeric/string format validators are not supported.
  - **Anthropic** (`output_config.format`) requires `additionalProperties: false` on every object, and refuses numeric `minimum` / `maximum`, array `maxItems` and an empty schema (`{}`). The answer is a `400` whose message names the keyword. Properties left out of `required`, `enum`, `anyOf`, `$ref` / `$defs`, `pattern` and `format` are accepted. This was checked against the API on 2026-12-06; [Anthropic's structured-outputs page](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) has the current list.
  The same `responseSchema` is not guaranteed to work unchanged across all four providers; validate on the provider you target, and keep schemas conservative if you plan to swap providers at runtime.
- **Anthropic in versions up to 0.4.2.** Those versions emulated structured output on Anthropic with a synthetic tool and a forced `tool_choice`. Compared with that:
  - It works on Fable 5.1 / 5.2, Sonnet 5.5 and Opus 5.5, which refuse a forced `tool_choice` with a `400`.
  - The answer streams. `streaming` turns `true`, and `content` holds partial JSON until the stream ends.
  - The schema subset is narrower. A schema that relied on the looser tool `input_schema` (no `additionalProperties: false`, `minimum` / `maximum`, …) now gets a `400` and has to be adjusted.
- **`responseSchemaName` default.** When omitted or explicitly `undefined`, the library falls back to `"response"` for providers that require a name (OpenAI's `json_schema.name`). Passing an empty string is **not** special-cased — OpenAI will reject it.

## Multimodal

User-turn content can be an array of parts instead of a plain string. This is the v1 multimodal surface — text + image inputs on any of the four providers.

### Part types

```ts
type AiContentPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mediaType?: string };

type AiContent = string | AiContentPart[];
```

`url` accepts either an `http(s)://...` URL or a `data:<mediaType>;base64,<payload>` URL. `mediaType` is optional — providers that need an explicit media type fall back to parsing it from the data: URL header.

### Using multimodal content

```js
// Via AiCore.send() — prompt argument accepts the array directly:
await core.send([
  { type: "text", text: "Identify the breed." },
  { type: "image", url: "https://example.com/dog.jpg" },
], { model: "gpt-4o" });

// Via <ai-agent>.prompt — same shape:
el.prompt = [
  { type: "text", text: "Identify the breed." },
  { type: "image", url: dataUrlFromFileInput },
];
await el.send();
```

### Provider wire formats

| Provider | Text part | Image (http/https URL) | Image (data: URL) |
|---|---|---|---|
| OpenAI / Azure | `{ type: "text", text }` | `{ type: "image_url", image_url: { url } }` | same `image_url` — data: URL passed through |
| Anthropic | `{ type: "text", text }` | `{ type: "image", source: { type: "url", url } }` | `{ type: "image", source: { type: "base64", media_type, data } }` |
| Google (Gemini) | `{ text }` | **Throws** at `buildRequest` — fetch + encode first | `{ inlineData: { mimeType, data } }` |

### `mediaType` resolution

| Input URL shape | How `mediaType` is resolved |
|---|---|
| `data:image/png;base64,...` | Parsed from the data: URL header. The optional `mediaType` field overrides when set. |
| `https://...` on OpenAI / Azure | **Not used** — the URL is passed through to `image_url.url` as-is; the provider infers the media type from the URL / response headers. |
| `https://...` on Anthropic | **Not used on the client** — sent as `source: { type: "url", url }` and the provider fetches and inspects the bytes server-side. Requires `anthropic-version: 2023-06-01` (the version this library pins) or newer; on older versions only base64 image sources were accepted. |
| `https://...` on Google (Gemini) | **Rejected** at `buildRequest` — Gemini's `inlineData` takes bytes, not URLs. |

You only need to supply `mediaType` explicitly when the URL alone cannot reveal it (rare — most CDNs serve images with a correct content type).

### Provider size and count limits

The library does **not** enforce provider-side image limits — a too-large or too-many image payload fails at request time with a provider 4xx. Rough current caps to size prompts against:

| Provider | Per-image size | Count per request |
|---|---|---|
| OpenAI / Azure | ~20 MB (total request payload limit applies) | many, but request-size-bounded |
| Anthropic | 5 MB per image | up to ~100 images |
| Google (Gemini) | ~20 MB `inlineData` (base64 expansion factor included — the raw bytes must fit under the provider's total request payload cap) | many |

Confirm on the provider's own documentation before relying on exact numbers; the limits above drift faster than library releases.

### `detail` / image-cost tuning is not exposed in v1

OpenAI's `image_url.detail` (`"low"` / `"high"` / `"auto"`) and equivalent knobs on other providers are not reachable through `AiContentPart`. If you need to control per-image token cost, wrap the proxy response / extend the provider — this surface may gain a `detail?: "low" | "high" | "auto"` field additively in a later minor release.

### Scope and constraints

- **v1 = user-message images only.** Assistant/system/tool messages with array content are flattened to concatenated text; only `user` messages carry mixed parts on the wire.
- **No audio / video / file input.** Future additions will extend `AiContentPart` additively.
- **No automatic fetching.** The library does not transform http(s) URLs into data: URLs; providers that require base64 (Gemini) fail early with a clear error so clients know to pre-encode.
- **Assistant outputs stay text.** Models may describe images but current providers return text-only assistant messages, so `content` in assistant replies is always a string. **Forward-compat caveat:** as providers ship image-generation-as-assistant-turn (DALL·E 3, Imagen 3, Gemini 2.0 image output), this contract will likely widen so that assistant `content` can also be `AiContentPart[]`. The plan is additive — the `AiContentPart` union already covers the shape — but a v2 that flips assistant `content` from `string` to `AiContent` on the output side is the kind of change that propagates into every binding that does `msg.content.slice(...)` or pattern-matches on string. If you build long-term code against `el.messages`, treat assistant `content` as `string` today *and* write against a narrowed `AiContent` type, e.g. `typeof m.content === "string" ? m.content : m.content.map(...)`, so a future widening does not ripple into every consumer.

## Abort

In-flight requests can be aborted:

```javascript
const aiEl = document.querySelector("ai-agent");
aiEl.abort(); // Cancels streaming or pending request
```

A new `send()` call automatically aborts any previous request, and so does assigning `messages` (see [Conversation History](#conversation-history)). A `send()` that is refused by validation (empty `prompt`, missing `model`, an invalid option) changes nothing: the running request goes on, and `error` keeps its value.

**An abort takes effect at once.** When `abort()` returns, the aborted `send()`'s messages are already out of `messages`. `loading` / `streaming` turn `false` and the call resolves to `null` right after that, without waiting for the network or for a tool handler (see [Error handling within the loop](#error-handling-within-the-loop)). The request a new `send()` builds therefore never contains what the aborted one had added.

Versions up to 0.6.0 took the messages out only after the aborted call had unwound. A `send()` made while another was running, a double click on a send button, or `abort()` followed by `send()` in the same task therefore sent the aborted prompt along with the new one.

In [remote mode](#remote-mode), `abort()` also cancels a `send()` that has not been sent to the server yet — one still waiting for the server to acknowledge a `provider` change. That call is never sent: it resolves to `null` at once, and because nothing reached the server, `loading` / `error` / `messages` are left as they are. A `send()` made after the `abort()` is not affected. If that acknowledgement reports a failed `provider` change, the cancelled call still resolves to `null`; the failure is in `error` and the next `send()` refuses as usual. Removing the element is not an abort in remote mode: it settles every pending `send()` — this one included — as a transport failure (`null`, `error` with `code: "WC_BINDABLE_DISPOSED"`; see [Error contract](#error-contract)). Whichever comes first decides: an `abort()` made right after the removal no longer changes that, and a call already cancelled by `abort()` is not reported as disposed.

### What stays in state after abort

- **`messages`** — rolled back. The `{ role: "user", ... }` push from the aborted `send()` (and any tool-result / intermediate assistant turns from a tool-use loop) is removed so retry sees a clean history.
- **`content`** — **left as the partial assistant text accumulated up to the abort point.** It is not cleared. The last `ai-agent:content-changed` carries that same text, so a bound view and the property agree (the same holds after a failure). The next `send()` resets it to `""` when it starts, before any answer arrives. If you want abort to clear the visible response immediately, observe the `loading` → `false` transition and wipe the bound view yourself.
- **`loading` / `streaming`** — both reset to `false`.
- **`usage`** — kept at whatever the partial stream reported (it is reset to `null` at the start of the next `send()`).
- **`finishReason`** — `null`. It was reset when the aborted `send()` started, and an aborted `send()` has no answer whose ending it could describe.
- **`error`** — not set. Aborts are treated as a normal control-flow signal, not a failure. `send()` resolves to `null`. The abort wins over whatever the request was about to report: aborting while an HTTP error response is still being read sets no `error` either.

### Retry and backoff

`<ai-agent>` does **not** retry failed requests, apply exponential backoff, or rate-limit on its own. Provider 4xx/5xx surface as `el.error` with the raw status — the consumer decides whether to retry, switch model, surface to the user, or queue for later. Retry policy belongs at the proxy layer (where you can apply per-tenant quotas) or in framework state (where you can debounce against UI intent), not inside the I/O primitive.

**There is no built-in timeout either.** A request whose response never comes, a stream that stops sending, and a tool handler that never returns all leave `loading` at `true` until something ends the `send()`. A generation can legitimately take minutes, so the limit is the consumer's to set; `abort()` ends the `send()` in each of these cases:

```js
const timer = setTimeout(() => aiEl.abort(), 60_000);
try {
  const answer = await aiEl.send();   // null when the timer aborted it
} finally {
  clearTimeout(timer);
}
```

A timeout is an abort: `send()` resolves to `null` and `error` stays `null`. To cut off a stalled stream instead of a slow one, restart the timer from an `ai-agent:content-changed` listener.

`AiHttpError` exposes `retryAfter?: number` (seconds) populated from the response's `Retry-After` header when the provider sends one (commonly on 429 / 503, and on Anthropic's 529 overload). Both delta-seconds and HTTP-date forms of the header are normalized; past-dated or missing values leave the field `undefined`. A consumer-side retry queue can read this directly instead of parsing `body`:

```ts
bind(aiEl, (name, value) => {
  if (name !== "error" || !value || typeof value !== "object") return;
  if (value.status === 429 && typeof value.retryAfter === "number") {
    scheduleRetry(value.retryAfter);
  }
});
```

## Programmatic Usage

```javascript
const aiEl = document.querySelector("ai-agent");

// Set prompt and send
aiEl.prompt = "What is the meaning of life?";
const result = await aiEl.send();

console.log(result);          // Complete response text
console.log(aiEl.content);    // Same as result
console.log(aiEl.messages);   // Conversation history
console.log(aiEl.usage);      // { promptTokens, completionTokens, totalTokens }
console.log(aiEl.finishReason); // "stop", or "length" when the answer was cut off
console.log(aiEl.loading);    // false
console.log(aiEl.streaming);  // false
```

## Input Validation

`<ai-agent>` and `AiCore` validate request parameters up front so that bad values surface as immediate errors instead of provider `400` responses or silent NaN payloads.

| Option | Accepted | Rejected |
|--------|----------|----------|
| `temperature` | any finite `number` | `NaN`, `±Infinity` |
| `max-tokens` / `maxTokens` | positive integer (`>= 1`) | `0`, negative, `NaN`, non-integer (e.g. `1.5`) |
| `provider` (attribute) | `"openai" \| "anthropic" \| "azure-openai" \| "google"` | anything else |
| `model` | a non-empty string | missing or empty |

Behavior on invalid input:

- `core.send()` throws `Error("... temperature must be a finite number, got ...")` / `Error("... maxTokens must be a positive integer, got ...")` synchronously.
- `<ai-agent>` `send()` rejects with the same error; no HTTP request is dispatched. That holds in remote mode too: the element checks the two numbers before anything is sent to the server.
- **The `temperature` and `max-tokens` attributes are read as numbers, and text that is not a number is rejected like `NaN`**: `temperature="abc"`, `temperature="0,7"`, `max-tokens="10px"` make `send()` reject. An absent attribute, an empty one (`temperature=""`) and a whitespace-only one all mean "not set": the option is left out of the request. Assigning `null` or `undefined` to the `temperature` / `maxTokens` property removes the attribute. Versions up to 0.6.0 sent the request without the option when the attribute was not a number, and `el.temperature = null` wrote the attribute `"null"`.
- `<ai-agent>` `provider` attribute: `setAttribute("provider", "bogus")` does **not** throw through `attributeChangedCallback`. `el.error` is populated, and any subsequent `send()` rejects until the attribute is corrected; correcting it clears that error. A request already running is **not** stopped: it finishes with the provider it started with (call `abort()` to stop it). The DOM attribute stays as the user wrote it for inspectability.
- A rejected `send()` changes nothing else: `messages` and `error` keep their values, and a request already running goes on.
- Providers invoked directly (`new OpenAiProvider().buildRequest(...)`) apply the same validation, so every path is consistent.

## Optional DOM Triggering

If `autoTrigger` is enabled (default), clicking an element with `data-aitarget` triggers the corresponding `<ai-agent>` element's `send()`:

```html
<button data-aitarget="chat">Send</button>
<ai-agent id="chat" provider="openai" model="gpt-4o" base-url="/api/ai"></ai-agent>
```

Event delegation is used — works with dynamically added elements.

A click has nobody to hand a rejected `send()` to, so a refusal (an empty `prompt`, a missing `model`, an invalid option) is reported the way `trigger` reports it: `el.error` holds the `Error` and `ai-agent:error` fires, on every refused click. The next `send()` that starts clears it. Versions up to 0.6.0 fired the event and left `el.error` at `null`.

## Elements

### `<ai-agent>`

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `provider` | `string` | — | `"openai"`, `"anthropic"`, `"azure-openai"`, or `"google"` |
| `model` | `string` | — | Model name or Azure deployment name |
| `base-url` | `string` | — | API endpoint URL |
| `api-key` | `string` | — | API key (development only) |
| `system` | `string` | — | System message (shortcut) |
| `no-stream` | `boolean` | `false` | Disable streaming |
| `temperature` | `number` | — | Generation temperature. Newer Claude models refuse it, see [Anthropic](#anthropic). |
| `max-tokens` | `number` | — | Maximum output tokens |
| `api-version` | `string` | `2024-02-01` | Azure OpenAI API version |

| Property | Type | Description |
|----------|------|-------------|
| `content` | `string` | Current response (streams in real-time) |
| `messages` | `AiMessage[]` | Conversation history (read/write) |
| `usage` | `AiUsage \| null` | Token usage |
| `finishReason` | `AiFinishReason \| null` | Why the last answer ended (`"length"` = cut off at the token limit) |
| `loading` | `boolean` | `true` while request is active |
| `streaming` | `boolean` | `true` while receiving chunks |
| `error` | `AiHttpError \| Error \| null` | Error info |
| `prompt` | `string \| AiContentPart[]` | User input text, or multimodal content parts |
| `trigger` | `boolean` | Set to `true` to send |
| `tools` | `AiTool[] \| null` | Tool declarations (JS property only) |
| `toolChoice` | `"auto" \| "none" \| { name } \| undefined` | Tool-use mode (JS property only) |
| `maxToolRoundtrips` | `number \| undefined` | Roundtrip cap for tool-use loop (JS property only) |
| `responseSchema` | `Record<string, any> \| null` | JSON Schema for structured output (JS property only) |
| `responseSchemaName` | `string \| undefined` | Name tag for providers that accept one (default `"response"` when undefined; JS property only) |
| `providerOptions` | `AiProviderOptions \| null` | [Provider-specific request fields](#provider-specific-request-fields-provideroptions) (JS property only; local mode only, not declared in `wcBindable`) |

| Method | Description |
|--------|-------------|
| `send()` | Send the current `prompt` (runs the tool-use loop if `tools` is set) |
| `abort()` | Cancel the in-flight request |

### `<ai-message>`

Declarative prompt content. Two use cases in a single element:

| `kind` | Behavior |
|---|---|
| `system` (default) | Becomes `options.system` for every `send()`. If the `system` attribute is set on `<ai-agent>`, that attribute wins and this element is ignored. Only the first such child is used. In [remote mode](#remote-mode) the text is sent from the page to the server with every `send()`; when the server pins the system prompt, leave this element out — see [Pinning the system prompt server-side](#pinning-the-system-prompt-server-side). |
| `user` / `assistant` | Seeded into `messages` once, as a **few-shot template**. All such children are collected in document order. Seeding is skipped if `messages` was assigned (see the seeding rules below), or in remote mode (the server owns conversation state). |

> **Why `kind`, not `role`?** The W3C `HTMLElement.role` ARIA reflection collides with custom values like `"system"` / `"user"`, which are not valid ARIA roles and would pollute the accessibility tree. `<ai-message>` therefore uses `kind`; a bare `role` attribute is ignored (an `<ai-message>` with only `role="user"` resolves to the `"system"` default).

The message content is taken from the element's text content with `String.prototype.trim()` applied — leading/trailing whitespace and indentation newlines from HTML authoring are stripped, so `<ai-message>\n  Hello\n</ai-message>` seeds `"Hello"`. If you need literal trailing whitespace in a few-shot example, set `messages` programmatically instead. Shadow DOM suppresses rendering. Whitespace-only children are skipped during seeding.

**Ordering contract.** Children are walked in **document order**. The first child whose `kind` resolves to `"system"` (explicit `kind="system"` or no `kind` attribute at all) becomes `options.system`, read again on every `send()`; all `kind="user"` / `kind="assistant"` children are concatenated into the seed `messages` array in the order they appear. System and user/assistant children can therefore be interleaved in markup without affecting the seeded conversation — the system-prompt and history channels are independent. A child with any other `kind` goes into neither.

**Seeding rules.** The few-shot seed is applied at most once per element, and an assignment always wins over it:

- **When.** Right after `connectedCallback`, in a microtask (so children constructed imperatively before `appendChild` have time to upgrade). If there were no `user` / `assistant` children yet, the element looks again when the document has finished parsing, and at the latest right before the first `send()` builds its request. The later looks cover a `send()` made in the same task that inserted the element, and a page where the element's definition was registered before the parser reached the tag (the element then connects before its children exist).
- **An assignment settles it.** Once `el.messages` has been assigned — before or after connect, and `[]` counts — the children are never seeded over it. A refused assignment (a malformed message) settles nothing.
- **A state store bound to `messages` is an assignment.** The store writes its initial value into the element, so the store's history wins and the children are ignored, also when that initial value is `[]`. Put the few-shot examples into the store's initial value instead.
- **The first accepted `send()` settles it.** From then on the history is the conversation: `<ai-message>` children added later are ignored.
- **Once means once.** Moving the element in the document, or clearing `messages` and re-attaching it, does not seed again.

To grow a few-shot template dynamically, push directly to `el.messages`:

```js
el.messages = [...el.messages, { role: "user", content: "..." }, { role: "assistant", content: "..." }];
```

Versions up to 0.6.0 seeded only in that first microtask and only into an empty history. A `send()` in the inserting task went out without the examples, an element defined before it was parsed never got them, `messages = []` before connect was overwritten by the seed, and an element moved after its history had been cleared was seeded a second time.

```html
<!-- System prompt only -->
<ai-agent provider="openai" model="gpt-4o" base-url="/api/ai">
  <ai-message kind="system">
    You are a helpful coding assistant.
    Always provide TypeScript examples.
  </ai-message>
</ai-agent>

<!-- Few-shot template: system + example turn -->
<ai-agent provider="openai" model="gpt-4o" base-url="/api/ai">
  <ai-message kind="system">Translate English to French. Reply with the translation only.</ai-message>
  <ai-message kind="user">Hello</ai-message>
  <ai-message kind="assistant">Bonjour</ai-message>
  <ai-message kind="user">Good morning</ai-message>
  <ai-message kind="assistant">Bonjour</ai-message>
</ai-agent>
```

The next `send()` appends the new user prompt to the seeded history, so the model sees the full few-shot context plus the live question.

## wc-bindable-protocol

Both `AiCore` and `<ai-agent>` declare `wc-bindable-protocol` compliance.

### Core (`AiCore`)

```typescript
static wcBindable = {
  protocol: "wc-bindable",
  version: 1,
  properties: [
    { name: "content",   event: "ai-agent:content-changed" },
    { name: "messages",  event: "ai-agent:messages-changed" },
    { name: "usage",     event: "ai-agent:usage-changed" },
    { name: "finishReason", event: "ai-agent:finish-reason-changed" },
    { name: "loading",   event: "ai-agent:loading-changed" },
    { name: "streaming", event: "ai-agent:streaming-changed" },
    { name: "error",     event: "ai-agent:error" },
  ],
};
```

### Shell (`<ai-agent>`)

```typescript
static wcBindable = {
  ...AiCore.wcBindable,
  properties: [
    // Same descriptors as AiCore, except that `error` gains a getter which
    // revives the Core's JSON-safe AiSerializedError snapshot into an Error,
    // so bind() consumers of the element see the same value as `el.error`
    // (with the original exception's stack only when the Core is local).
    ...AiCore.wcBindable.properties.map(p => p.name === "error"
      ? { ...p, getter: (e) => reviveError(e.detail) }
      : p),
    { name: "trigger", event: "ai-agent:trigger-changed" },
  ],
};
```

`AiCore.wcBindable` itself declares no getters: on a server, `RemoteShellProxy` builds its `update` messages from the Core's declaration, and those must carry the JSON-safe snapshot.

`AiCore.originalError` (the exception behind `error`, for server-side logging) is deliberately **not** declared, so it is never bound, synced or sent — see [Logging the original exception](#logging-the-original-exception-coreoriginalerror).

`AiCore.providerOptions` is not declared either, for the opposite direction: a remote client must not be able to set it — see [Provider-specific request fields server-side](#provider-specific-request-fields-server-side).

## Framework Integration

Since `<ai-agent>` is CSBC + `wc-bindable-protocol`, it works with any framework through thin adapters from `@wc-bindable/*`.

### React

```tsx
import { useWcBindable } from "@wc-bindable/react";
import type { AiAgentValues } from "@csbc-dev/ai-agent";

function Chat() {
  const [ref, { content, messages, loading, streaming }] =
    useWcBindable<HTMLElement, AiAgentValues>();

  return (
    <>
      <ai-agent ref={ref} provider="openai" model="gpt-4o" base-url="/api/ai" />
      <ul>
        {messages?.map((m, i) => (
          <li key={i} className={m.role}>{m.content}</li>
        ))}
        {streaming && <li className="assistant">{content}</li>}
      </ul>
    </>
  );
}
```

### Vue

```vue
<script setup lang="ts">
import { useWcBindable } from "@wc-bindable/vue";
import type { AiAgentValues } from "@csbc-dev/ai-agent";

const { ref, values } = useWcBindable<HTMLElement, AiAgentValues>();
</script>

<template>
  <ai-agent :ref="ref" provider="openai" model="gpt-4o" base-url="/api/ai" />
  <ul>
    <li v-for="(m, i) in values.messages" :key="i" :class="m.role">{{ m.content }}</li>
    <li v-if="values.streaming" class="assistant">{{ values.content }}</li>
  </ul>
</template>
```

### Svelte

```svelte
<script>
import { wcBindable } from "@wc-bindable/svelte";

let content = $state("");
let messages = $state([]);
let streaming = $state(false);
</script>

<ai-agent provider="openai" model="gpt-4o" base-url="/api/ai"
  use:wcBindable={{ onUpdate: (name, v) => {
    if (name === "content") content = v;
    if (name === "messages") messages = v;
    if (name === "streaming") streaming = v;
  }}} />

<ul>
  {#each messages as m, i (i)}
    <li class={m.role}>{m.content}</li>
  {/each}
  {#if streaming}
    <li class="assistant">{content}</li>
  {/if}
</ul>
```

### Vanilla — `bind()` directly

```javascript
import { bind } from "@wc-bindable/core";

const aiEl = document.querySelector("ai-agent");

bind(aiEl, (name, value) => {
  if (name === "content") {
    document.getElementById("response").textContent = value;
  }
});
```

## Remote Mode

`<ai-agent>` can run its Core on a different host and drive the Shell in the browser over WebSocket.

Two independent reasons to choose this mode:

1. **You need server-owned state.** Authoritative conversation history, protocol-level rate limiting and quotas, per-user audit logging, or cross-device session continuity. These are difficult to bolt onto a stateless backend proxy.
2. **You are building the backend from scratch.** `AiCore` already implements provider abstraction, SSE parsing, streaming, abort propagation, and the `wc-bindable-protocol` wire format. A remote deployment reuses that on the server and needs ~15 lines of glue (see [Server setup](#server-setup)). Writing a backend proxy from scratch means reimplementing per-provider URL/header/streaming forwarding and abort handling yourself.

### When to stay with a backend proxy instead

- You already have HTTP proxy or API-gateway infrastructure and want `<ai-agent>` to slot into it. WebSocket deployments have their own operational shape (sticky sessions, idle timeouts, separate scaling), which is only worth it if you gain something from (1) above.
- Your deployment target cannot host long-lived WebSocket connections (some serverless platforms, CDN-fronted edge functions).
- You only need to keep the API key out of the browser. Either mode does that — pick by infrastructure fit, not by the API-key requirement alone.

```
browser                                         server
┌────────────────────┐    WebSocket    ┌───────────────────────┐
│ <ai-agent>  (Shell) │  ─────────────▶ │ RemoteShellProxy      │
│ RemoteCoreProxy    │  ◀───────────── │  ↕                    │
└────────────────────┘                 │ AiCore → fetch(LLM)   │
                                       └───────────────────────┘
```

The Shell exposes the same surface — `prompt`, `model`, `content`, `messages`, `error`, `send()`, `abort()` — whether the Core is local or remote. `provider` / `model` / streaming state / conversation history are all synced through `wc-bindable-protocol`.

### Enable remote mode

Set the `remote` config before calling `bootstrapAi()` (or before the first `<ai-agent>` connects):

```js
import { bootstrapAi } from "@csbc-dev/ai-agent";

bootstrapAi({
  remote: {
    enableRemote: true,
    remoteSettingType: "config",
    remoteCoreUrl: "wss://example.com/ai-agent",
  },
});
```

Or load the environment-resolving auto entrypoint (see below) and skip `bootstrapAi()`:

```js
import "@csbc-dev/ai-agent/auto/remoteEnv";
```

### Configuration order constraint

`<ai-agent>` reads `config.remote.enableRemote` once, in its constructor, to decide whether to instantiate a local `AiCore` or open the remote proxy. As a consequence:

- Call `bootstrapAi({ remote: { enableRemote: true, ... } })` **before any `<ai-agent>` element is constructed**. Constructing happens at custom-element upgrade time — i.e. as soon as the tag is parsed in the DOM or `document.createElement("ai-agent")` is called *after* `customElements.define("ai-agent", Ai)` (which `bootstrapAi` performs).
- Switching `enableRemote` after elements already exist will not migrate them. The safest order is `bootstrapAi(...)` → first DOM mount.
- HMR / repeated `bootstrapAi` calls that flip `enableRemote` mid-session can leave previously-upgraded elements in the old mode while new elements come up in the new mode. Reload the page (or recreate the elements) when toggling mode in development.

### Pre-attach state in remote mode

In **local mode**, the Core is created in the constructor, so setting `el.messages = [...]` or `el.prompt = "..."` before appending the element to the DOM works (the Core stores them). In **remote mode**, the proxy is opened in `connectedCallback`, so:

- Setting `el.messages = [...]` before the element is connected is a no-op (the proxy does not exist to receive the write).
- Append the element to the DOM first, wait for the initial sync (`ai-agent:messages-changed` fires), then set imperative state. Or use the declarative DOM form (`<ai-message kind="user">…</ai-message>` children) for an initial prompt — note that those are not seeded in remote mode either; the server owns conversation state.
- Imperative calls made right after appending, before the initial sync has arrived, are not lost: they are queued and sent in call order once the sync has been processed (see [Calls made before the initial sync](#calls-made-before-the-initial-sync)). The sync is delivered first, so `el.messages` briefly shows the server's history before such an assignment replaces it.

### Calls made before the initial sync

Connecting sends a `sync` request. Until the server's answer has been processed, `<ai-agent>` holds every call it would send — the `provider` attribute ack, `el.messages = [...]`, `send()`, `abort()` — and sends them in call order right after ([SPEC-extensions.md § Pre-sync call state machine](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC-extensions.md#pre-sync-call-state-machine), which makes this a MUST for the client proxy). This is done by `@wc-bindable/remote`'s `RemoteCoreProxy`, and since 0.13 it is the only way it works. Nothing but the `sync` request leaves the browser until the server is known to be compatible, so the server never acts on a call the client then reports as failed:

- **The element is removed before the sync arrives** (e.g. a route change right after `send()`): `send()` resolves to `null` with `code: "WC_BINDABLE_DISPOSED"`, and the server never receives the `send` — no LLM request is issued.
- **The client refuses the server's sync response** — its declaration has another `protocol` identifier, or the response lacks the wire baseline (the `setAck` / `undefinedProperties` / `getterFailures` capabilities and a complete declaration fingerprint, which every `@wc-bindable/remote` since 0.7.1 sends): the queued calls reject with `code: "WC_BINDABLE_PROTOCOL_ERROR"`, and the server has applied none of them (no `messages`, no `provider` change, no inference). Later calls are transport failures (`"WC_BINDABLE_TERMINAL_FAILURE"`).

Against a compatible server the outcome is the same as sending at once — `RemoteShellProxy` answers frames in order. What the queue means in practice:

| | Behavior |
|---|---|
| Queue bound | 1 024 calls per element (the library's `maxPreSyncQueue` default); a call beyond that fails with `code: "WC_BINDABLE_PRE_SYNC_QUEUE_FULL"` — into `el.error`, and for `send()` as a transport failure (`send()` resolves to `null`). An element issues a handful. |
| No answer to the `sync` | The client waits 30 s for it (the library's `syncTimeoutMs`). Then every call made since connecting — queued `send()`s included — fails with `code: "WC_BINDABLE_SYNC_TIMEOUT"`, a transport failure: into `el.error`, and `send()` resolves to `null`. The connection is unusable from then on: later calls fail at once with `"WC_BINDABLE_TERMINAL_FAILURE"` until the element is removed and attached again, which opens a new connection. |
| `provider` / `messages` acks | Their 30 s timeout counts from the call, the wait for the sync included, so with no sync they fail with `"WC_BINDABLE_SYNC_TIMEOUT"` as above. A `provider` change that fails like this is a transport failure, not a refused value: a `send()` waiting for it, and every later one until `provider` is set again, resolves to `null` without being sent (it would run on the server's previous provider). |
| `send()` | Has no reply timeout (`timeoutMs: 0`); a queued `send()` waits for the sync (at most 30 s, as above) and then for the reply. Removing the element or losing the connection settles it — as it does a `send()` still waiting for a queued `provider` ack: `send()` resolves to `null` and `el.error` is set (transport failure). |
| `abort()` | Queued behind a queued `send()`, so it still cancels that send on the server. A `send()` still waiting for a queued `provider` ack is not queued yet; `abort()` cancels it on the client and it is never sent (see [Abort](#abort)). |
| Element removed before the sync | Queued calls are dropped without being sent. |

**`remote.preSyncBehavior` is deprecated and ignored.** Up to `@csbc-dev/ai-agent` 0.3, `preSyncBehavior: "eager"` made `<ai-agent>` write these calls to the socket at once. `@wc-bindable/remote` 0.13 removed that mode, so the setting no longer changes anything: `setConfig` still accepts `"queue"` and `"eager"` (and still rejects anything else), `getConfig()` still reads the value back, and `"eager"` logs a warning in development. Remove it from your config. A custom server that never answers `sync` no longer works with `<ai-agent>`: it has to answer it.

### `remoteSettingType`

| Value | Resolution order for `remoteCoreUrl` |
|-------|--------------------------------------|
| `"config"` (default) | Uses the literal `remoteCoreUrl` string you pass in. |
| `"env"` | `globalThis.process?.env?.AI_REMOTE_CORE_URL` → `globalThis.AI_REMOTE_CORE_URL` → `""`. Good for Node bundler replacement (Vite `define`, webpack `DefinePlugin`) or `<script>window.AI_REMOTE_CORE_URL = "..."</script>` before the first `<ai-agent>` connects. |

### Error surface

Remote-mode failures are exposed through the same `ai-agent:error` event and `el.error` getter as local mode. Two classes of failures are surfaced locally even though they originate outside the server's `AiCore`:

- **Connection failures.** Initial failure fires `ai-agent:error` with `Error("... WebSocket connection failed: <url>")`; a drop after `open` uses `"connection lost"`. If the server had synced `loading`/`streaming`=`true`, they are reset to `false` so the UI does not stay busy.
- **Transport-layer errors during `send()`.** Recognised by the error's `code` ([SPEC-extensions.md § Error envelope](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC-extensions.md#error-envelope)), not its message: `"WC_BINDABLE_TERMINAL_FAILURE"` (the connection closed or the transport's send threw — the transport's own error, such as a raw `DOMException` from `WebSocket.send`, is the `cause` — or the proxy is in its terminal state, e.g. for every call after a refused sync response or a sync timeout), `"WC_BINDABLE_DISPOSED"` (the element was removed), `"WC_BINDABLE_PRE_SYNC_QUEUE_FULL"` and `"WC_BINDABLE_SYNC_TIMEOUT"` (see [Calls made before the initial sync](#calls-made-before-the-initial-sync)) and `"WC_BINDABLE_TIMEOUT"`. Only the client proxy sets these codes — one arriving from the server is re-coded `"WC_BINDABLE_REMOTE_THROW"` — so a server-side error is never taken for a transport failure. An error without a code is never one either: since `@wc-bindable/remote` 0.11 the proxy codes every failure it builds, so a code-less error comes from the server. For all of these, `el.send()` resolves to `null`, `el.error` is populated, `loading`/`streaming` are reset.

Any other `send()` failure is re-thrown, matching the local-mode contract: errors thrown by the server's `AiCore.send()` before it dispatches (validation such as a missing `model`), a non-JSON argument (`"WC_BINDABLE_INVALID_JSON_VALUE"`, see below) and `"WC_BINDABLE_PROTOCOL_ERROR"` — the client refused the server's sync response (a different protocol version, or a server older than the supported range), or a wire bug, which retrying cannot fix. A call reported as `"WC_BINDABLE_ABORTED"` resolves to `null` without an error, like any abort.

Failures the server's `AiCore` records after dispatch (provider HTTP 4xx/5xx, network failures, `maxToolRoundtrips` exceeded, unparseable responses, …) behave as in local mode: `el.send()` resolves to `null` and `el.error` is populated. The Core holds non-HTTP failures as a plain `{ name, message }` snapshot (see [Values sent over the wire](#values-sent-over-the-wire-jsonvalue)), and `<ai-agent>` revives it into an `Error` with that `name` / `message` — both for a live update and for the initial sync of a Core that already holds an error. The exception itself (its `stack`, `cause`, extra fields, class) stays on the server as `core.originalError` — see [Logging the original exception](#logging-the-original-exception-coreoriginalerror). The revived `Error`'s `stack` is not the server's: it is the stack of the browser code that rebuilt it. (A local element's `el.error` keeps the original exception's stack — the Core runs in the page.)

### Values sent over the wire (`JsonValue`)

`@wc-bindable/remote` ≥ 0.10 transmits strict JSON values only — `null`, booleans, strings, finite numbers, plain arrays and plain objects — and validates them before sending instead of letting `JSON.stringify` reshape them. `Date`, `NaN` / `±Infinity`, `Map` / `Set`, class instances, functions, symbol keys, sparse arrays and nested `undefined` are rejected rather than silently converted. Since 0.13 so is a string (or an object key) that contains an unpaired UTF-16 surrogate, such as text cut in the middle of an emoji, and both sides also refuse values they *receive* that are not JSON data or are nested deeper than 256 levels.

What `<ai-agent>` and `AiCore` handle for you:

- **Unset options are omitted.** `send()` puts only the options you actually set (`temperature`, `max-tokens`, `tools`, `toolChoice`, `maxToolRoundtrips`, `responseSchema`, `responseSchemaName`, `stream-options`) into the `send` command, exactly like local mode.
- **`undefined`-valued properties mean "absent".** In the prompt parts, tool declarations (whose `handler` is stripped as well), `toolChoice`, `responseSchema` and `el.messages = [...]`, a property whose value is `undefined` (`{ type: "image", url, mediaType: undefined }`, `toolCalls: undefined`, …) is omitted before sending — the meaning it already has in local mode. `AiCore` applies the same rule to the history it stores, so server code that assigns `core.messages` or calls `core.send()` with such fields still syncs to the browser.
- **Core state is JSON-safe.** `AiCore.error` is a plain `AiHttpError` (projected even when the failure was thrown as a `Response` or a class instance — see [Headless Usage](#headless-usage-core-only)) or a frozen `AiSerializedError` (`{ name, message }` — no `stack`), never an `Error` instance; `<ai-agent>` presents the latter as an `Error` (see [Error contract](#error-contract)). The exception itself, stack included, stays on the server as `core.originalError`, which is not declared and never sent.

What stays your responsibility: put only JSON data into `el.prompt`, `el.messages`, `el.tools` (`parameters`), `el.toolChoice` and `el.responseSchema` — convert `Date`s to ISO strings, unwrap reactive-library values that carry accessors or symbol keys (MobX `toJS()`, Vue `toRaw()`, Solid `unwrap()`), and truncate text by code points (`Array.from(text).slice(0, n)`), not with `text.slice(0, n)`, which can split a surrogate pair. Anything else fails before it reaches the network:

| Where | How a non-JSON value surfaces |
|---|---|
| `el.send()` (prompt, tools, `toolChoice`, `responseSchema`) | `send()` rejects with an `Error` whose `code` is `"WC_BINDABLE_INVALID_JSON_VALUE"` and whose message names the path (e.g. `args[1].responseSchema.default is Date`). Nothing is sent; `el.error`, `loading` and `messages` are unchanged. |
| `el.messages = [...]` | `el.error` / `ai-agent:error` carry the same coded error; the server's history is unchanged. |

On the server the rule applies to what the Core emits: if a custom `AiCore` subclass or provider puts a non-JSON value into a bindable property (`messages`, `usage`, …), `RemoteShellProxy` logs a warning and drops that update — or, on the initial sync, lists the property in `getterFailures` so the client keeps its last value — instead of sending it.

### `remoteCoreUrl` is required when enabled

Setting `enableRemote: true` with an empty URL does not throw out of `appendChild`. Instead, `connectedCallback` catches the initialization error, fires `ai-agent:error`, and exposes the same `Error` through `el.error`.

### Auto entrypoints

| Entrypoint | Behavior |
|------------|----------|
| `@csbc-dev/ai-agent/auto` | Registers the custom elements with default (local) config. |
| `@csbc-dev/ai-agent/auto/remoteEnv` | Registers the custom elements and enables remote mode with `remoteSettingType: "env"`. `AI_REMOTE_CORE_URL` is resolved when a `<ai-agent>` element initializes its remote connection. |

### Credential forwarding (`forward-credentials`)

In remote mode, `<ai-agent>` does **not** transmit `api-key` / `base-url` / `api-version` to the server by default. The server is the source of truth for provider credentials (the canonical Case B1 deployment shape), so anything the client puts in those attributes is silently dropped from the wire payload.

```html
<!-- Default: api-key is dropped, never sent to the server. -->
<ai-agent provider="openai" api-key="this-stays-local"></ai-agent>
```

If your server is a trusted transparent proxy that needs the per-request key (multi-tenant gateway, BYO-key model, …), opt in with `forward-credentials="true"`:

```html
<!-- Opt-in: api-key is sent over the WebSocket. -->
<ai-agent provider="openai"
          api-key="sk-..."
          base-url="wss://gateway.example/proxy"
          forward-credentials="true"></ai-agent>
```

Behavior summary:

| `api-key` set? | `forward-credentials` | Wire payload | Console |
|---|---|---|---|
| no | — | no creds | silent |
| yes | `false` (default) | no creds | one-time `console.error` per element (production-visible — set `forward-credentials="true"` if you actually want forwarding) |
| yes | `true` | `apiKey` / `baseUrl` / `apiVersion` included | one-time dev-mode `console.warn` (acknowledgement that you're forwarding a secret) |

> **Secure by default.** Remote mode does **not** forward client-side credentials. If you set `api-key` on a remote-mode `<ai-agent>` without `forward-credentials="true"`, the key is stripped from the wire payload and a production-visible `console.error` fires once per element so the silent drop is never a surprise. Only opt in when your server is a trusted transparent proxy that genuinely needs the per-request key.

`forwardCredentials` is also exposed as a JS property:

```js
document.querySelector("ai-agent").forwardCredentials = true;
```

Local mode ignores this flag entirely (the Core uses the credentials directly without crossing a network).

### Server setup

`AiCore` itself runs unchanged on the server. Wire it to the browser by pairing it with `RemoteShellProxy` + `WebSocketServerTransport` from `@wc-bindable/remote`.

Import server code from **`@csbc-dev/ai-agent/server`**. It exports `AiCore`, the providers, the tool registry (`registerTool`, …) and the types, but not `<ai-agent>` / `<ai-message>`: the default entry defines those custom elements, which extend `HTMLElement`, so loading it in Node throws `ReferenceError: HTMLElement is not defined`. The one server-only addition is [`withoutThrowInternals`](#keeping-server-stack-traces-out-of-throw-replies-withoutthrowinternals), a transport wrapper that keeps the server's stack traces and `cause` chains out of the browser whatever the shell's options say.

#### Minimal example (Node + `ws`)

```ts
import { WebSocketServer } from "ws";
import { RemoteShellProxy, WebSocketServerTransport } from "@wc-bindable/remote";
import { AiCore, withoutThrowInternals } from "@csbc-dev/ai-agent/server";

const wss = new WebSocketServer({ port: 8080, path: "/ai-agent" });

wss.on("connection", (ws) => {
  const core = new AiCore();
  // RemoteShellProxy leaves stack / cause out of `throw` replies by default;
  // the wrapper keeps them out whatever the shell's options say, and onThrow
  // logs each refused call here.
  const transport = withoutThrowInternals(new WebSocketServerTransport(ws), {
    onThrow: (error) => console.error("call failed:", error),
  });
  const shell = new RemoteShellProxy(core, transport);

  // Log failures with the original exception (class, stack, cause). The
  // browser only receives `core.error`'s JSON-safe snapshot;
  // `core.originalError` is not part of the wire contract and stays here.
  core.addEventListener("ai-agent:error", () => {
    if (core.originalError) console.error(core.originalError);
  });

  ws.on("close", () => {
    core.abort();      // cancel any in-flight inference
    shell.dispose();   // unbind and release the Core
  });
});
```

Point the browser at `wss://<host>:8080/ai-agent` via `remoteCoreUrl`. Instantiate `AiCore` **per connection** — `AiCore` owns conversation history, in-flight `AbortController`, and streaming state, and must not be shared across sessions.

> **`@wc-bindable/remote` 0.14.** This package depends on `@wc-bindable/core` / `@wc-bindable/remote ^0.14.0`; the server you wire up should resolve the same minor (pre-1.0, a minor bump can change behavior — 0.11 to 0.13 did). The wire format has not changed since 0.10, and a client and a server on 0.10 or later interoperate. `@wc-bindable/remote` 0.13 and later supports Node.js 22 and later. What you get with no code change:
> - **Declaration fingerprint.** The server emits a structural fingerprint of `AiCore.wcBindable` on every sync, and the client compares it to its own. A client running a mismatched `@csbc-dev/ai-agent` version is detected up front (the client logs a warning naming the fields that differ) instead of failing per message.
> - **Capabilities negotiation** (`setAck` / `undefinedProperties` / `getterFailures`). A sync response without them is refused (`WC_BINDABLE_PROTOCOL_ERROR`).
> - **Strict `JsonValue` wire values.** Both proxies validate every value they send and receive instead of letting `JSON.stringify` reshape it — see [Values sent over the wire](#values-sent-over-the-wire-jsonvalue). `AiCore` keeps all of its own state JSON-safe for this (including `error`), so a stock `new RemoteShellProxy(new AiCore(), transport)` needs nothing extra.
> - **No server stack in `throw` replies.** `RemoteShellProxy` sends a refused call's error as `name` / `message` / `code` unless you pass `includeStack` / `includeCause: true` — see [`withoutThrowInternals`](#keeping-server-stack-traces-out-of-throw-replies-withoutthrowinternals).
> - **Limits with defaults** (since 0.13): the shell answers a connection's 1 025th pending call with `WCB_REMOTE_SHELL_PENDING_LIMIT` (`maxPendingCalls`), and `WebSocketServerTransport` closes a connection that leaves more than 16 MiB unsent (`maxBufferedBytes`) — every `messages` update carries the whole history, images included, so raise it if long multimodal conversations go to slow clients.
>
> Calls `<ai-agent>` makes before the first sync response are held until it has been processed — see [Calls made before the initial sync](#calls-made-before-the-initial-sync). Nothing changes on the server side.
>
> Both `RemoteShellProxy` (server) and `RemoteCoreProxy` (client, inside `<ai-agent>`) accept an optional `logger` so the layer's diagnostics route through your own sink — `<ai-agent>` already wires one that respects this package's dev-mode gate. On the server, pass a structured logger and optionally bound memory against slow peers:
>
> ```ts
> const shell = new RemoteShellProxy(core, transport, {
>   logger: { warn: (m, ...x) => log.warn(m, ...x), error: (m, ...x) => log.error(m, ...x) },
> });
> ```

#### Keeping server stack traces out of `throw` replies (`withoutThrowInternals`)

```ts
import { withoutThrowInternals } from "@csbc-dev/ai-agent/server";

function withoutThrowInternals(
  transport: ServerTransport,                       // from @wc-bindable/remote
  options?: { onThrow?: (error: unknown) => void },
): ServerTransport;
```

When a call from the browser fails on the server, `RemoteShellProxy` answers it with a `throw` reply. For `AiCore` that is a `send()` its validation refuses (a missing `model`, an empty prompt, an invalid option, …) and a refused `provider` / `messages` assignment (`<ai-agent>` sets both with an ack). [SPEC-extensions.md § Error envelope](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC-extensions.md#error-envelope) says producers SHOULD omit the thrown error's `stack` and `cause` on an untrusted boundary: they carry the server's file paths and module layout, and through `cause` whatever an `Error` there holds — and the client proxy makes a received `stack` the `stack` of the `Error` that `send()` rejects with. Since `@wc-bindable/remote` 0.11, `RemoteShellProxy` omits both unless it is constructed with `includeStack` / `includeCause: true` (0.10 always sent them, [wc-bindable-protocol#38](https://github.com/wc-bindable-protocol/wc-bindable-protocol/issues/38)).

`withoutThrowInternals` is defence in depth on top of that default: it removes both from every `throw` reply, whatever the shell's options say. Behind a shell with its defaults it changes nothing. It is what keeps them off the wire when the shell does include them — because you want `onThrow` to log them (below), or because the shell is configured by code that does not know its transport faces a browser. Wrap the transport you hand to `RemoteShellProxy`, as in the [minimal example](#minimal-example-node--ws) and the [example server](examples/remote/server/server.js):

- **Only `throw` replies change.** Each is sent with a copy of its `error` without `stack` and `cause`; `name`, `message` and `code` are kept, so the browser's rejection reads the same and keeps its `code`. `sync` / `update` / `return` pass through unchanged — `core.error` is already a `{ name, message }` snapshot.
- **`onThrow` gets the reply before it is stripped.** It is called with the reply's `error`: the envelope `RemoteShellProxy` built, not the thrown value itself — `name`, `message` and `code` when present, plus `stack` / `cause` only when the shell was constructed with `includeStack` / `includeCause: true`. (With `@csbc-dev/ai-agent` 0.3, on `@wc-bindable/remote` 0.10, it always had them.) If it throws, the reply is still sent. To log a refused call's server stack and cause without sending them, let the shell include both and keep the wrapper as the last hop:

  ```ts
  const shell = new RemoteShellProxy(
    core,
    withoutThrowInternals(new WebSocketServerTransport(ws), {
      onThrow: (error) => log.error({ error }, "call failed"), // with stack and cause
    }),
    // Only behind the wrapper: on their own, these send both to the browser.
    { includeStack: true, includeCause: true },
  );
  ```
- **Nothing else is touched.** The thrown error and `core.originalError` keep their stack, and a local `<ai-agent>`, whose Core runs in the page, never goes through it. `onMessage` / `onClose` / `dispose` are forwarded to the wrapped transport.

Failures the Core records on `error` do not depend on it; log those from [`core.originalError`](#logging-the-original-exception-coreoriginalerror).

##### Pooling and reuse on edge runtimes

On platforms where cold start on `new AiCore()` is a real cost (CF Workers, Vercel Edge, Lambda at low concurrency), a pool of pre-warmed Cores is sometimes attractive. `AiCore` is not a thread-safe pool entry, but its *per-request* state can be reset to pool-entry condition between requests:

1. **Cancel any in-flight work.** `core.abort()` — no-op when idle; otherwise aborts the active `fetch` and the streaming pipeline.
2. **Reset conversation history.** `core.messages = []` — emits `messages-changed` and rebuilds internal state.
3. **Drop tool handler bindings carrying the previous principal.** Call `core.unregisterTool(name)` for every per-user handler registered via `core.registerTool()`, or recreate the Core entirely if you don't track what was registered (new construction is cheap — the cold-start cost is mostly `fetch` warm-up, not object allocation).

After (1)–(3), `content` / `usage` / `loading` / `streaming` / `error` are observable state, not hidden machinery; the next `send()` clears them at turn start (`_setLoading(true); _setStreaming(false); _setError(null); _setUsage(null);`) so stale values do not leak into the next request's event stream. **What you must not reuse**: anything that captured the previous connection's user in a closure (tool handlers, custom provider instances, `EventTarget` listeners attached to the Core by the previous session's code). The process-wide `registerTool()` map survives — that is by design for user-agnostic tools, so pool cleanup must not blanket-clear it.

For WebSocket servers, the simpler and safer default is a fresh `AiCore` per `connection` event. Pool only when profiling actually shows construction as the bottleneck.

#### Logging the original exception (`core.originalError`)

`core.error` is what the browser receives, so it is always JSON-safe: a plain `AiHttpError` or a frozen `{ name, message }` snapshot (see [Values sent over the wire](#values-sent-over-the-wire-jsonvalue)). It has no class, no `stack`, no `cause` and no extra fields. To log or monitor the failure itself on the server, read **`core.originalError`**:

```ts
class AiCore extends EventTarget {
  get error(): AiHttpError | AiSerializedError | null; // declared in wcBindable — sent to the browser
  get originalError(): Error | null;                    // NOT declared — stays in this process
}
```

In a remote setup this is the only place the exception is available. A failed `send()` resolves to `null` and the failure goes to the browser only as the `error` update, so your server code never sees it otherwise. Read it in an `ai-agent:error` listener on the Core, as in the [minimal example](#minimal-example-node--ws). The [example server](examples/remote/server/server.js) does the same:

```js
wss.on("connection", (ws) => {
  const core = new ServerAiCore();
  core.provider = provider;
  // ...
  core.addEventListener("ai-agent:error", () => {
    const err = core.originalError;
    if (err) console.error("[ai-agent:server] request failed:", err); // or log.error({ err }, "request failed")
  });
});
```

- **What it holds.** It is always an `Error` (or `null`):

  | `core.error` | `core.originalError` |
  |---|---|
  | snapshot of a thrown `Error` (network failure, provider `buildRequest` throw, unparseable response, `maxToolRoundtrips` exceeded, …) | that `Error` instance itself — its class, `stack`, `cause` and any extra fields intact (for example Node's `TypeError: fetch failed` with the socket error in `cause`) |
  | `AiHttpError` (a provider 4xx / 5xx, or a thrown `Response` / HTTP-error object) | `Error` named `"AiHttpError"` with the message `HTTP <status> <statusText>` (`HTTP <status>` when `statusText` is empty). Its `cause` is the original value: the response fields as the Core read them (`{ status, statusText, body, retryAfter? }`), or the thrown `Response` / object, including what the projection drops (headers, URL, extra fields) |
  | snapshot of any other thrown value (a string, a plain object without `status` / `statusText`, …) | the `Error` the Core built in its place, with the same `name` / `message` as `core.error`: an object with a string `message` gives that `message` and its `name`; any other value gives `String(value)` (`"<unstringifiable thrown value>"` when that throws). Nothing else of the thrown value is kept, and it is not attached as `cause` |
  | `null` | `null` |

- **When it changes.** It is set together with `error`, **before** the Core dispatches `ai-agent:error`, so a listener on the Core (or on the `target` you constructed it with) can read it. It is `null` whenever `error` is, including when the next `send()` clears both at its start.
- **What it covers.** Only failures the Core records on `error` appear here. A validation rejection thrown before the request starts (a missing `model`, an empty prompt, …) does not change `error`, so it does not change `originalError` either. In remote mode that rejection reaches the browser as the `send()` rejection; to log it on the server, use the `onThrow` of [`withoutThrowInternals`](#keeping-server-stack-traces-out-of-throw-replies-withoutthrowinternals) (with its `stack` only if the shell includes it). An abort records nothing.
- **It never crosses the wire.** It is not declared in `AiCore.wcBindable`. `RemoteShellProxy` reads, forwards and accepts only declared names, so this value is never sent in a `sync` or an `update`. A client cannot invoke or set it: a hand-written `cmd originalError` is refused with `WC_BINDABLE_UNDECLARED_COMMAND`, and a `set` with `WC_BINDABLE_UNDECLARED_INPUT`. The declaration fingerprint is unchanged. Do not add it to the declaration. An `Error` is not a JSON value, so `RemoteShellProxy` would drop its updates and report it in `getterFailures`.
- It is returned as is, not copied. It is the exception object itself.

#### Injecting the provider API key server-side

This is the whole reason to run remote. `<ai-agent>.send()` in remote mode forwards `{ model, stream, system, ... }` plus whichever optional settings are set from the DOM element to the server as `send` command arguments (`send()` in [components/Ai.ts](src/components/Ai.ts)); `apiKey` / `baseUrl` / `apiVersion` are included only with `forward-credentials` (see above). In a hardened deployment the incoming options therefore carry no `apiKey` — the server must supply it before calling the provider:

```ts
class ServerAiCore extends AiCore {
  override async send(prompt: string, options: AiRequestOptions): Promise<string | null> {
    return super.send(prompt, {
      ...options,
      apiKey: process.env.OPENAI_API_KEY!,
      baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com",
    });
  }
}

// wss.on("connection", ws => { const core = new ServerAiCore(); ... })
```

**Set `baseUrl` in the same override, always.** It is where the key is sent. `options` comes from the client: a page with `forward-credentials`, or any client that writes the `send` arguments itself, can put its own `baseUrl` there. An override that injects the key and leaves `options.baseUrl` in place delivers the server's key to that host. To accept endpoints from clients, check them against an allowlist here.

Also consider pinning `model` / `provider` / `maxTokens` server-side when the browser value is not trusted — the client can set any value it wants, and the server is the last line of defense for cost and quota controls. The same holds for `system`, which decides what the model is told to do — see the next section.

#### Pinning the system prompt server-side

In remote mode the system prompt is one of the `send` arguments. The Shell collects it from the `system` attribute, or from the first `<ai-message kind="system">` child, and sends it with **every** `send()`. Two things follow:

- **It is a value the page chooses.** A server that passes `options.system` through lets whoever controls the page rewrite the model's instructions.
- **It is uploaded each time.** A long prompt kept in the page goes up again, in full, with every send.

To pin it, replace it in the same `send` override that injects the key:

```ts
const SYSTEM_PROMPT = "You are the shop's assistant. Answer only about orders.";

class ServerAiCore extends AiCore {
  override async send(prompt: string | AiContentPart[], options: AiRequestOptions): Promise<string | null> {
    return super.send(prompt, {
      ...options,
      apiKey: process.env.ANTHROPIC_API_KEY!,
      baseUrl: "https://api.anthropic.com", // where the key goes: never the client's value
      system: SYSTEM_PROMPT, // what the page sent as `system` is not used
    });
  }
}
```

With the prompt pinned on the server, leave the `system` attribute and `<ai-message kind="system">` out of the page. The Shell then sends `system: ""`, and the override replaces it.

**The history is a second way in.** `messages` is a declared input, so the client can set it, and a `role: "system"` entry in the history reaches the provider as a system instruction next to the pinned prompt. When the page is not trusted, refuse such entries in the server Core as well:

```ts
class ServerAiCore extends AiCore {
  // ... send() as above

  // An accessor is overridden as a pair: a `set` alone would hide the inherited `get`.
  override get messages(): AiMessage[] {
    return super.messages;
  }
  override set messages(value: AiMessage[]) {
    if (Array.isArray(value) && value.some(m => m?.role === "system")) {
      throw new Error("system messages are not accepted from the client");
    }
    super.messages = value;
  }
}
```

`RemoteShellProxy` answers the refused `set` with a `throw`, which `<ai-agent>` reports as `el.error`. The server's history is left as it was.

#### Provider-specific request fields server-side

[`providerOptions`](#provider-specific-request-fields-provideroptions) is a property of the Core, so in remote mode the server sets it, on the Core it creates for the connection:

```ts
wss.on("connection", (ws) => {
  const core = new ServerAiCore();
  core.providerOptions = {
    anthropic: { body: { output_config: { effort: "low" } } },
  };
  // … new RemoteShellProxy(core, transport)
});
```

A client can neither set nor read it. It is not a `send` option (a `providerOptions` key in the `send` arguments is ignored), and it is not declared, so `RemoteShellProxy` refuses a `set` for it and never puts it in a `sync` or an `update`. An `<ai-agent>` that has `providerOptions` set in remote mode sends nothing of it and logs one `console.error` saying so. The client still chooses `provider`, so give an entry for each provider you allow.

Two limits:

- **It does not override the client's options.** `temperature`, `system`, `maxTokens` and the rest are whatever the `send` arguments say; pin those in the `send` override, as in the two sections above.
- **A header goes wherever the request goes.** A header set here is sent to the `baseUrl` of the request. If one of them is a secret (a gateway token), pin `baseUrl` in the `send` override, exactly as for the key.

#### Registering tool handlers server-side

When `<ai-agent>` runs in remote mode, handler functions in `el.tools` are stripped before serialization (functions are not JSON-encodable). The server resolves handlers by name from a process-wide registry populated via `registerTool()`:

```ts
import { registerTool } from "@csbc-dev/ai-agent/server";

registerTool("get_weather", async ({ location }) => {
  // Runs server-side: full access to secrets, database connections, private APIs.
  return await fetchWeather(location);
});

registerTool("search_kb", async ({ query, limit }) => {
  return await queryVectorStore(query, limit);
});
```

Client side continues to pass full `AiTool` entries (including `handler` for local fallback); the Shell strips `handler` on send. If a client declares a tool that is not registered on the server, the loop inserts an error tool message and continues — the model typically backs off gracefully.

**Per-user authorization must use the per-Core registry, not the process-wide one.** The module-level `registerTool()` is a single `Map` keyed by tool name — a handler registered inside `createCores` with a user-specific closure will silently overwrite any earlier connection's handler of the same name, and subsequent `send()` calls from the older session will execute the newer user's handler. Use `core.registerTool()` for anything that depends on the authenticated principal:

```ts
createCores: (user) => {
  const core = new ServerAiCore();
  // Bound to THIS connection's user — no cross-connection leakage.
  core.registerTool("delete_account", async (args) => {
    if (!user.permissions.includes("account:delete")) throw new Error("forbidden");
    return deleteAccount(user.sub, args);
  });
  return core;
}
```

Resolution order at tool-call time is: per-call `tool.handler` → `core.registerTool()` instance registry → module-level `registerTool()` process registry. Keep the module-level registry for stateless, user-agnostic tools (a pure weather lookup that takes no user context); put anything gated on identity / permissions on the Core instance.

**Both registries are gated by `AiRequestOptions.tools`.** The registry is a *handler* fallback — it never widens the per-request tool catalog. If a model hallucinates or replays a tool name that the current `send()` call did not declare in `options.tools`, the call is answered with a `"not defined on this send() invocation"` error tool message regardless of what is registered. This prevents a privileged registered handler (for example a `delete_account` bound to a different endpoint) from being reachable just because the model produced its name.

**HMR / hot-reload.** Bundlers that re-execute the registering module (Vite, webpack) will call `registerTool("name", handler)` a second time with a *different* function reference. The registry silently replaces the entry in both cases — same security shape as the `createCores` overwrite above, now stretched across a reload cycle where an older browser tab's in-flight `send()` can reach the newly-installed handler. The library emits one `console.warn` per reference-changing overwrite **only in development builds** (gated on `import.meta.env.DEV` / `NODE_ENV !== "production"`); production runs stay silent by design, so a noisy reload cycle does not reach end-user consoles. Silence the dev warning and drop the footgun by pairing registration with `unregisterTool(name)` in your bundler's dispose hook:

```ts
import { registerTool, unregisterTool } from "@csbc-dev/ai-agent";

registerTool("get_weather", getWeatherHandler);

if (import.meta.hot) {
  import.meta.hot.dispose(() => unregisterTool("get_weather"));
}
```

If a production deployment needs a louder signal for bootstrap-ordering bugs (the same module registering twice with different handlers at startup), wrap `registerTool` in application code that checks `getRegisteredTool(name)` first and throws, rather than relying on the dev-only warning.

#### A server Core subclass cannot add members to `<ai-agent>`

`<ai-agent>` always builds its client proxy from `AiCore.wcBindable`, whatever Core the server runs. A subclass on the server can change how the declared members behave (`ServerAiCore` above does), but it cannot widen what the element exposes. When the server Core's own `static wcBindable` declares more than `AiCore` does:

- **An added property does not reach the page.** The server still sends it, in the sync response and in every update, and the client proxy drops it. The element has no such member, and `bind()` on the element never delivers it.
- **An added command or input has no caller.** Nothing on the element invokes or sets a member `AiCore.wcBindable` does not declare.
- **Development builds warn on every connection.** The declaration fingerprint differs, so the client logs `declaration fingerprint mismatch between client and server` with the names that exist only on the server, followed by `ignored sync value for undeclared property "…"` and `ignored update for undeclared property "…"`. The first message suggests checking the package version on both sides; with a subclass, the declaration is the cause.
- **The declared members keep working** — `content`, `messages`, `send()` and the rest are unaffected.

This is by design: `AiCore.wcBindable` is the remote contract of `<ai-agent>`, which is an LLM client. To carry something else next to the conversation (a second output, another command), write a Core and a Shell of your own for it. `@wc-bindable/remote` is used the same way there, and that Core can still run an `AiCore` on the server as its model client.

#### Authenticated deployments (pair with `<auth0-gate>`)

A public WebSocket endpoint that dispenses LLM tokens is a direct cost vector. Production deployments should gate the Core on an authenticated handshake. The recommended pattern is to combine `<auth0-gate>` in remote mode with `createAuthenticatedWSS` from `@csbc-dev/auth0/server` (0.7.0 or later), and use its `createCores` hook to construct `ServerAiCore` only after token verification:

```ts
import { createAuthenticatedWSS } from "@csbc-dev/auth0/server";

await createAuthenticatedWSS({
  port: 8080,
  auth0Domain: "example.auth0.com",
  auth0Audience: "https://api.example.com",
  allowedOrigins: ["https://app.example.com"],
  createCores: (user) => {
    const core = new ServerAiCore();  // user identity / quotas can be captured in closure
    core.addEventListener("ai-agent:error", () => {
      if (core.originalError) console.error(user.sub, core.originalError);
    });
    return core;
  },
  // The client is gone: stop paying for an answer nobody will read.
  onConnectionClose: (core) => (core as ServerAiCore).abort(),
});
```

`createAuthenticatedWSS` builds the transport and the `RemoteShellProxy` around the Core itself, and disposes them when the connection ends. That has two consequences here:

- [`withoutThrowInternals`](#keeping-server-stack-traces-out-of-throw-replies-withoutthrowinternals) has no place to go. Stack traces stay on the server all the same, as long as you do not set `includeStack` / `includeCause` in `proxyOptions`.
- It accepts messages of up to 256 KiB. A `send()` with images can be larger, and the server then closes the connection (`1009`). Raise `maxPayload` for that, up to 1 MiB: the transport underneath drops anything beyond.

See [README-REMOTE.md of `@csbc-dev/auth0`](https://github.com/csbc-dev/auth0/blob/main/README-REMOTE.md#server-side) and its [SPEC-REMOTE.md](https://github.com/csbc-dev/auth0/blob/main/SPEC-REMOTE.md) for the handler options, close codes, and the `auth:refresh` contract used when Auth0 access tokens expire mid-session.

#### Cleanup checklist

- `ws.on("close", ...)` → `core.abort()` then `shell.dispose()`; with `createAuthenticatedWSS`, `onConnectionClose` → `core.abort()`. Without `abort()`, an in-flight `fetch` keeps running until the provider responds and racks up token cost for a client who is already gone.
- Do not reuse a `RemoteShellProxy` or `AiCore` across reconnects — the client's fresh WebSocket triggers a new `connection` event, and a new Core/proxy pair is cheap.
- If you front the WebSocket with a reverse proxy (nginx, CloudFront, ALB), raise the idle timeout above your longest expected streaming response — provider completions can run for minutes under high `max_tokens`.

## Configuration

```javascript
import { bootstrapAi } from "@csbc-dev/ai-agent";

bootstrapAi({
  autoTrigger: true,
  triggerAttribute: "data-aitarget",
  tagNames: {
    ai: "ai-agent",
    aiMessage: "ai-message",
  },
  remote: {
    enableRemote: false,         // true で WebSocket 経由の remote Core に切り替え
    remoteSettingType: "config", // "config" | "env"
    remoteCoreUrl: "",           // "config" の時に使われる URL
    // preSyncBehavior は非推奨で無視される（初回 sync 応答前の呼び出しは常にキューされる。Remote Mode 参照）
  },
});
```

## TypeScript Types

```typescript
import type {
  IAiProvider, AiMessage, AiUsage, AiRequestOptions,
  AiProviderRequest, AiStreamChunkResult, AiStreamChunkError, AiProviderOptions, AiProviderOptionsEntry,
  AiHttpError, AiSerializedError, AiAgentCoreValues, AiAgentValues,
  AiRole, AiToolCall, AiTool, AiToolChoice, AiToolCallDelta,
  AiContent, AiContentPart, AiContentTextPart, AiContentImagePart,
} from "@csbc-dev/ai-agent";

// Server code (Node): the same runtime API and types without the elements —
// the registry for remote-mode tool handler resolution, and the transport
// wrapper that keeps server stack traces out of `throw` replies.
import { registerTool, unregisterTool, withoutThrowInternals } from "@csbc-dev/ai-agent/server";
import type { WithoutThrowInternalsOptions } from "@csbc-dev/ai-agent/server";
```

```typescript
type AiRole = "system" | "user" | "assistant" | "tool";

type AiFinishReason = "stop" | "length" | "tool_use" | "safety" | "other";

interface AiToolCall {
  id: string;
  name: string;
  arguments: string;   // JSON string
}

type AiContentPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mediaType?: string };

type AiContent = string | AiContentPart[];

interface AiMessage {
  role: AiRole;
  content: AiContent;
  toolCalls?: AiToolCall[];   // assistant turn that requested tools
  toolCallId?: string;        // role === "tool" result correlation
  finishReason?: AiFinishReason;       // populated on stored assistant turns
  providerHints?: Record<string, any>; // namespaced per-provider overrides
}

interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  handler?: (args: any) => unknown | Promise<unknown>;
}

type AiToolChoice = "auto" | "none" | { name: string };

interface AiUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  // Prompt-cache counts: the parts of promptTokens that were read from the
  // cache and written to it. Present only when the provider reports them;
  // absent otherwise — see "Usage and the prompt cache".
  cacheReadTokens?: number;
  cacheCreationTokens?: number;   // Anthropic only
}

interface AiHttpError {
  status: number;
  statusText: string;
  body: string;
  retryAfter?: number;   // seconds; populated from the `Retry-After` header when present
}

// Frozen JSON-safe snapshot of a non-HTTP failure, as held by AiCore.error.
// No `stack`: it is what the browser receives (the stack stays on originalError).
interface AiSerializedError {
  readonly name: string;
  readonly message: string;
}

interface AiAgentCoreValues {   // values of AiCore
  content: string;
  messages: AiMessage[];
  usage: AiUsage | null;
  finishReason: AiFinishReason | null;   // why the last completed send() ended
  loading: boolean;
  streaming: boolean;
  error: AiHttpError | AiSerializedError | null;
}

interface AiAgentValues extends AiAgentCoreValues {   // values of <ai-agent>
  error: AiHttpError | Error | null;   // the element revives AiSerializedError into an Error
  trigger: boolean;
}

// The Core's two error accessors (excerpt of the AiCore class).
class AiCore extends EventTarget {
  get error(): AiHttpError | AiSerializedError | null; // bindable; what the browser receives
  get originalError(): Error | null;                    // not bindable; the exception itself, in-process only
}

// Provider-specific request fields: AiCore.providerOptions / <ai-agent>.providerOptions.
interface AiProviderOptionsEntry {
  body?: Record<string, unknown>;     // fields for the JSON request body
  headers?: Record<string, string>;   // extra HTTP headers
}
type AiProviderOptions = Record<string, AiProviderOptionsEntry>;   // keyed by provider name

interface IAiProvider {
  readonly name?: string;   // the provider's key in AiProviderOptions
  // buildRequest / parseResponse / parseStreamChunk
}

// What parseStreamChunk returns for one SSE event.
interface AiStreamChunkResult {
  delta?: string;
  usage?: Partial<AiUsage>;
  toolCallDeltas?: AiToolCallDelta[];
  finishReason?: AiFinishReason;
  error?: AiStreamChunkError;   // the provider reported a failure inside the stream
  done: boolean;                // the end-of-stream marker; a stream needs this or a finishReason
}

interface AiStreamChunkError {
  type?: string;     // the provider's name for the failure ("overloaded_error", …)
  message: string;
}
```

## Provider Details

### Provider-specific request fields (`providerOptions`)

Every provider has request fields this package has no option for: Anthropic's `thinking` and `output_config.effort`, a beta header, OpenAI's `reasoning_effort`, a header your gateway asks for. `providerOptions` adds them to the request the provider builds. It is keyed by provider name; each entry takes `body` (fields for the JSON body) and `headers`:

```ts
core.providerOptions = {
  anthropic: {
    body: { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
    headers: { "anthropic-beta": "<beta-name>" },   // a beta the API knows; it answers an unknown one with a 400
  },
  openai: { body: { reasoning_effort: "low" } },
};
```

In local mode, set the same value on the element from script:

```js
document.querySelector("ai-agent").providerOptions = {
  anthropic: { body: { thinking: { type: "disabled" } } },   // Haiku 5.5: no thinking before the answer
};
```

The rules:

- **Only the current provider's entry is used.** The key is the provider's name: `"openai"`, `"anthropic"`, `"azure-openai"`, `"google"`, or the `name` of a [custom provider](#custom-provider) (one without a `name` gets nothing). The entry goes into every provider request of a `send()`, each round of a tool loop included.
- **It adds; it never replaces.** A body field or header the provider already set stays as it is, and nested objects are merged by the same rule: with a `responseSchema`, `output_config.effort` lands next to the provider's `output_config.format`. So `model`, `messages`, `max_tokens`, the tools and everything else built from the `send` options cannot be changed here. Header names are compared without regard to case.
- **It does not pin a value.** A field that has an option (`temperature`, `system`, …) is decided by that option whenever the caller passes it; the value here is used only when the option is left out. To fix what a client may send, override `send` on the server ([Pinning the system prompt server-side](#pinning-the-system-prompt-server-side)).
- **The key is not accepted here.** `Authorization`, `x-api-key`, `api-key` and `x-goog-api-key` are refused when you assign the value. The key goes in `api-key` / `apiKey`.
- **The value is checked and copied when you assign it.** It must be JSON data; a key set to `undefined` is left out. An unknown key inside an entry, a header value that is not a string, or a value `JSON.stringify` would drop or reshape (a function, `NaN`, a `Date`) throws at the assignment. The stored copy is frozen: to change it, assign a new object. `null` clears it.
- **It is not a `send` option and not declared in `wcBindable`.** A binding system cannot write it, and in remote mode the element's value is not sent: the server-side Core's own `providerOptions` applies, see [Provider-specific request fields server-side](#provider-specific-request-fields-server-side).

What a model does with a field is between you and the provider: the library sends it, and a field the model refuses comes back as the API's `400` in `error`. The response side is unchanged. For Anthropic, see [the notes on thinking and effort](#anthropic). The OpenAI field above follows OpenAI's documentation and was not run against the API.

### OpenAI

- Endpoint: `{base-url}/v1/chat/completions`
- Auth: `Authorization: Bearer {api-key}`
- Streaming: SSE with `data: {"choices":[{"delta":{"content":"..."}}]}` and `data: [DONE]`
- Cached input: `usage.prompt_tokens_details.cached_tokens` is reported as `usage.cacheReadTokens`, see [Usage and the prompt cache](#usage-and-the-prompt-cache)
- Usage: `stream_options: { include_usage: true }` requests usage in the final chunk. Emitted **only when `base-url` is unset by default** — custom `base-url` values are treated as potentially-incompatible (older Ollama / vLLM builds 400 on the field), so streaming `usage` is silently dropped against a transparent OpenAI proxy unless you opt in via `stream-options="always"`. See below.

#### `stream-options` attribute

OpenAI / Azure / OpenAI-compatible-only knob controlling the `stream_options` request field:

| Value | Effect |
|---|---|
| `auto` (default) | Include `stream_options` only when `base-url` is unset (i.e. talking to api.openai.com directly). |
| `always` | Always include. Use when `base-url` points at a transparent OpenAI proxy that supports the field — without this, streaming `usage` is silently dropped. |
| `never` | Never include. Use when your OpenAI-compatible endpoint 400s on `stream_options`. |

```html
<!-- Custom proxy that supports stream_options; force-include so usage works -->
<ai-agent provider="openai" base-url="/api/ai" model="gpt-4o" stream-options="always"></ai-agent>

<!-- OpenAI-compatible server that rejects stream_options -->
<ai-agent provider="openai" base-url="http://localhost:11434" model="llama3" stream-options="never"></ai-agent>
```

The same control is available as `AiRequestOptions.streamOptions` for direct `AiCore` users. Anthropic and Google ignore it.

### Anthropic

- Endpoint: `{base-url}/v1/messages`
- Auth: `x-api-key: {api-key}`, `anthropic-version: 2023-06-01`
- Direct access from a page: `anthropic-dangerous-direct-browser-access: true` is added when the code runs in a page (`document` exists), an `api-key` is set and the request goes to the official endpoint (`base-url` unset or `https://api.anthropic.com`) — the [development-only shape](#10-development-only-api-key-on-the-element). `api.anthropic.com` refuses a browser's CORS preflight without it. It is never sent to another `base-url` (a cross-origin proxy would have to allow the header in its own CORS answer), without a key, or by `AiCore` on a server
- Behind a proxy: do not forward the browser's `Origin` header. Anthropic answers a request that carries `Origin` without `anthropic-dangerous-direct-browser-access` with `401` (`CORS requests must set 'anthropic-dangerous-direct-browser-access' header`), even when the proxy added a valid key. `Referer`, `Sec-Fetch-Mode` and `Sec-Fetch-Site` do not trigger it. Build the upstream headers in the proxy instead of copying the incoming ones.
- Options some models refuse. The library sends what you set, and the API's `400` lands in `el.error`. Checked against the API on 2026-12-06:
  - `temperature`: Opus 4.7 / 4.8 / 5 / 5.5, Sonnet 5 / 5.5, Haiku 5.5 and Fable 5 / 5.1 / 5.2 accept only `1`. Any other value is a `400` (`` `temperature` is deprecated for this model. ``). Leave the attribute off for those models.
  - `toolChoice: { name }`: Fable 5.1 / 5.2, Sonnet 5.5 and Opus 5.5 refuse a forced tool choice with a `400` (`tool_choice: type "tool" and "any" are not supported for this model.`). `"auto"` and `"none"` work. To steer the model toward a tool, say so in the prompt.
- Thinking and effort: there is no option for them. Send the API's own fields through [`providerOptions`](#provider-specific-request-fields-provideroptions): `{ anthropic: { body: { thinking: { type: "adaptive" }, output_config: { effort: "low" } } } }`. Checked against the API on 2026-12-06:
  - `output_config: { effort }` is accepted by Haiku 5.5, Sonnet 5.5 and Opus 5.5. Sonnet 5.5 and Opus 5.5 also accept it together with a `responseSchema`.
  - `thinking: { type: "disabled" }` is accepted by Haiku 5.5, and the answer then uses no thinking tokens. Opus 5.5 refuses it with a `400` (`"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`), and Sonnet 5.5 refuses `thinking: { type: "enabled", budget_tokens }` the same way.
  - Haiku 5.5 thinks by default. Thinking tokens are part of `completionTokens` and count toward `max_tokens`, and the first character of `content` arrives after them.
  - Thinking blocks in an answer are skipped: they are not in `content` or `messages`, and a tool loop does not send them back. With thinking on, tool loops ran to the final answer on Haiku 5.5, Sonnet 5.5 and Opus 5.5.
- System: extracted from messages and placed in top-level `system` field
- Streaming: SSE with event types (`content_block_delta`, `message_start`, `message_delta`, `message_stop`)
- Usage: the input counts from `message_start` (and from `message_delta` when it repeats them), `output_tokens` from `message_delta` — merged by Core. `promptTokens` is `input_tokens` plus the two cache counts, see [Usage and the prompt cache](#usage-and-the-prompt-cache)
- Default `max_tokens`: 4096
- Structured output: `responseSchema` is sent as `output_config.format` (`json_schema`), see [Structured output](#structured-output). An Anthropic-compatible endpoint behind `base-url` has to implement that field.
- Prompt caching: set `providerHints.anthropic.cacheControl` on any `AiMessage` to mark a cache breakpoint — the wire representation of that message gets `cache_control: { type: "ephemeral" }` on its last content block (see [Provider hints](#provider-hints) below). Ignored by all other providers.

#### Provider hints

`AiMessage.providerHints` is a namespaced passthrough for provider-specific knobs the neutral surface cannot express. Keys are provider names; values are provider-defined objects shipped on the wire as-is. Unknown keys are silent no-ops (no request-time rejection).

**`providerHints.anthropic.cacheControl`** — Enable Claude's prompt caching on this message:

```ts
el.messages = [
  {
    role: "system",
    content: LONG_SYSTEM_PROMPT,        // > ~1024 tokens to be worth caching
    providerHints: { anthropic: { cacheControl: true } },
  },
  ...previousTurns,
];
```

| Hint value | Wire effect |
|---|---|
| `true` | Sugar: expands to `cache_control: { type: "ephemeral" }` on the last content block. |
| `{ type: "ephemeral" }` | Sent verbatim. Accepts future `type` values without a library release (e.g. if Anthropic introduces longer-TTL cache types). |
| any other shape | Ignored. |

Mechanics:

- **System caching.** A system message carrying the hint flips the top-level `system` field from a string to `[{ type: "text", text, cache_control }, ...]`. System messages without the hint in the same request render as plain text blocks in the same array. System prompts set via the `options.system` shortcut (or the `system` attribute on `<ai-agent>`) **cannot be cached** — there is no `AiMessage` to hang the hint on. To cache the system prompt, place it in `messages[]` as `{ role: "system", content, providerHints }` instead.
- **Message caching.** On user / assistant / tool messages, the hint attaches `cache_control` to the last content block (appending to an already-array content, or promoting a string content to `[{ type: "text", text, cache_control }]`). Place the hint on the message that marks your cache breakpoint — everything *up to and including* that block becomes the cacheable prefix.
- **Anthropic limit: 4 breakpoints.** The provider rejects a request with more than four `cache_control` marks. The library does not cap or warn — if you sprinkle hints on every message, Anthropic returns a 400 and `el.error` surfaces it. Mark only the stable prefix boundaries (system prompt, fixed few-shot preamble, long document, etc.).
- **No client-side eligibility check.** Whether the cached prefix actually exceeds Anthropic's token minimum (currently ~1024 input tokens, subject to change) is a runtime property the library does not inspect; the provider silently skips cache reuse when the prefix is too short.
- **Cross-provider safety.** Other providers ignore `providerHints.anthropic` entirely — `OpenAiProvider`, `AzureOpenAiProvider`, and `GoogleProvider` never read the namespace, so the same `AiMessage` history can flow to any provider without conditional shaping in the consumer.

The hint is intentionally permissive (no schema validation) so that new `cache_control` variants or other Anthropic-specific fields can be added at the call site without waiting for a library release — the tradeoff is that typos become silent no-ops. If caching appears ineffective, check `usage.cacheReadTokens` (below), then inspect the outgoing request body to verify the `cache_control` field landed where intended.

#### Usage and the prompt cache

`promptTokens` is the **whole input** of a call for every provider, the part that went through the prompt cache included. `cacheReadTokens` and `cacheCreationTokens` say how much of it was read from the cache and how much was written to it. They are parts of `promptTokens`, not additions to it.

| `AiUsage` field | Anthropic | OpenAI / Azure | Google | Meaning |
|---|---|---|---|---|
| `promptTokens` | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` | `prompt_tokens` | `promptTokenCount` | All input tokens of the call |
| `cacheReadTokens` | `cache_read_input_tokens` | `prompt_tokens_details.cached_tokens` | `cachedContentTokenCount` | The part of `promptTokens` served from the cache |
| `cacheCreationTokens` | `cache_creation_input_tokens` | — | — | The part of `promptTokens` written to the cache |
| `completionTokens` | `output_tokens` | `completion_tokens` | `candidatesTokenCount` | Output tokens |
| `totalTokens` | `promptTokens + completionTokens` | `total_tokens` | `totalTokenCount` | Input and output together |

- **Anthropic reports the input in three parts, and the provider adds them up.** The Messages API's `input_tokens` is only the uncached remainder; with caching in effect it can be two orders of magnitude smaller than what the model read. The uncached part is `promptTokens - cacheReadTokens - cacheCreationTokens`.
- **To estimate cost, use the parts.** Cache reads and cache writes are priced differently from plain input.
- **A cache hit shows up as `cacheReadTokens > 0`.** A reported `0` is kept, so `cacheReadTokens: 0` on every request is the sign that the prefix is not being reused.
- **The two fields are optional.** They are present when the API reports them and absent otherwise: behind a proxy that strips them, or from an OpenAI-compatible server that sends no `prompt_tokens_details`. `cacheCreationTokens` is set for Anthropic only.
- **Across a tool-use loop** the counts are summed over the provider calls of one `send()`, like the other `usage` fields.
- **What was checked.** The Anthropic counts were compared with the API's raw `usage` on 2026-12-06 (cache write, cache read, streaming and not). The OpenAI and Google columns follow those providers' documentation and were not run against their APIs.

> **Breaking change in 0.6.0 (Anthropic only).** Up to 0.5.0 `promptTokens` was `input_tokens` alone, and `totalTokens` left the cache tokens out. A request that read 7,436 tokens from the cache reported `{ promptTokens: 42, totalTokens: 66, cacheReadTokens: 7436 }`; it now reports `{ promptTokens: 7478, totalTokens: 7502, cacheReadTokens: 7436 }`. Code that built the whole input as `promptTokens + cacheReadTokens + cacheCreationTokens` now counts the cached part twice: use `promptTokens`. For OpenAI, Azure and Google the three counts are unchanged, and `cacheReadTokens` is new.

### Azure OpenAI

- Endpoint: `{base-url}/openai/deployments/{model}/chat/completions?api-version={api-version}`
- Auth: `api-key: {api-key}`
- Request/response format: same as OpenAI (inherits `parseResponse` and `parseStreamChunk`)

### Google (Gemini)

- Endpoint: `{base-url}/v1beta/models/{model}:generateContent` (non-stream) or `:streamGenerateContent?alt=sse` (stream)
- Auth: `x-goog-api-key: {api-key}`
- Role translation: `assistant` → `model` on request; Gemini's `model` role is parsed back to `assistant` on response
- System: extracted from messages and placed in top-level `systemInstruction.parts[].text`
- Streaming: SSE with `data: {...}` JSON chunks; the chunk that ends the answer carries `candidates[0].finishReason` (e.g. `STOP`, `MAX_TOKENS`, `SAFETY`). There is no end marker: the stream is read until the server closes it, because a usage-only chunk can follow. An `{ "error": … }` chunk fails the `send()` (see [Failures inside a stream](#failures-inside-a-stream))
- Blocked prompts: when the prompt itself is blocked there is no candidate, only `promptFeedback.blockReason`. It is reported as `finishReason` `"safety"` (`SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `IMAGE_SAFETY`) or `"other"` (anything else), with empty content, in streaming and non-streaming responses
- Usage: `usageMetadata.promptTokenCount` / `candidatesTokenCount` / `totalTokenCount`; `cachedContentTokenCount` is reported as `usage.cacheReadTokens`
- Multimodal: text + image input supported (see [Multimodal](#multimodal)). Images **must be `data:` URLs** — Gemini's `inlineData` takes inline base64 bytes, and http(s) URLs are not accepted by the API. Providing an http URL raises a synchronous error at `buildRequest` time with guidance to fetch+encode client-side. Audio/video parts are not yet exposed through `AiMessage`.
- Tool calling: the provider preserves a server-supplied `functionCall.id` verbatim (Vertex AI / newer API versions use this to disambiguate parallel same-name calls) and echoes it back in `functionResponse.id`. When no id is present (public v1beta API), a synthetic `gemini:<name>:<counter>` id is used internally for in-memory correlation and never serialized to the wire.
- Vertex AI (OAuth, region-specific endpoints) is out of scope for a dedicated provider; point `base-url` at a proxy if you need it.

## Security

> The `api-key` attribute is exposed in the DOM and is intended for **development and prototyping only**.
> In production, use `base-url` to point to a backend proxy that handles authentication server-side.

```html
<!-- Development -->
<ai-agent provider="openai" model="gpt-4o" api-key="sk-..." />

<!-- Production (recommended) -->
<ai-agent provider="openai" model="gpt-4o" base-url="/api/ai" />
```

## Error contract

A cross-cutting summary of how each failure class surfaces, consolidated from the per-section notes above ([Input Validation](#input-validation), [Tool use §Error handling within the loop](#error-handling-within-the-loop), [Structured output §Constraints](#constraints), [Abort](#abort), [Remote Mode §Error surface](#error-surface)). Use this to decide where to `try / catch` vs. where to bind state.

### Three channels

| Channel | What reaches it |
|---|---|
| **Synchronous throw / promise rejection from `send()`** | Precondition violations the caller must fix: invalid `temperature` / `maxTokens` / `maxToolRoundtrips` / `provider` (a `temperature` / `max-tokens` attribute that is not a number included), a missing `model`, empty or non-string/array `prompt`, `responseSchema` that is not a plain object, `responseSchema` + `tools` both set, Gemini + http(s) image URL. Also, in remote mode: the same validation raised by the **server's** `AiCore.send()` is re-thrown to match local-mode contract, and a `send()` argument that is not JSON data is rejected before sending (`code: "WC_BINDABLE_INVALID_JSON_VALUE"`, see [Values sent over the wire](#values-sent-over-the-wire-jsonvalue)), as is a call that finds the client and server on different protocol versions (`code: "WC_BINDABLE_PROTOCOL_ERROR"`). Wrap `send()` in `try / catch` to react. A `send()` started through `trigger` or a `data-aitarget` click has no caller to reject to: its rejection is put on `el.error` instead (next row). |
| **`el.error` state + `ai-agent:error` event** | Failures that originate after the request is dispatched: provider HTTP 4xx/5xx, network failures, a failure reported inside the stream or a stream cut off before its end ([Failures inside a stream](#failures-inside-a-stream)), `maxToolRoundtrips` exceeded, remote WebSocket connect failure / drop, remote transport-layer failures during `send()` — including those of a `provider` ack it is waiting for, and removing the element (`code` `"WC_BINDABLE_TERMINAL_FAILURE"` / `"WC_BINDABLE_DISPOSED"` / `"WC_BINDABLE_PRE_SYNC_QUEUE_FULL"` / `"WC_BINDABLE_SYNC_TIMEOUT"` / `"WC_BINDABLE_TIMEOUT"` — see [Error surface](#error-surface)). Identical in local and remote mode. `send()` resolves to `null`; `loading` / `streaming` are reset. Bind `error` for UI — do **not** `try / catch`. Also here: a `send()` refused when it was started through `trigger` or a `data-aitarget` click. |
| **Tool message payload (`{ error: "<message>" }`)** | Handler throws, handler results JSON cannot represent, arguments that are not valid JSON, unknown tool names and declared tools without a handler during the tool-use loop. The model sees the error in the next turn and typically recovers. `el.error` stays `null`; `send()` continues and resolves normally. Not directly observable from the caller — listen to `ai-agent:tool-call-completed` if you need UI hooks. |

### Per-failure reference

| Failure | Channel | `send()` result | `messages` | `el.error` |
|---|---|---|---|---|
| Invalid `temperature` / `maxTokens` / `maxToolRoundtrips` / `provider` / `prompt`, missing `model` | Sync throw → Promise reject | rejects | unchanged | unchanged |
| Any of the rejections in this table, when the `send()` was started through `trigger` or a `data-aitarget` click | `el.error` | — (no caller) | unchanged | `Error` (the rejection) |
| `responseSchema` not a plain object | Sync throw → Promise reject | rejects | unchanged | unchanged |
| `responseSchema` + `tools` both set | Sync throw → Promise reject | rejects | unchanged | unchanged |
| Gemini + http(s) image URL | Sync throw → Promise reject | rejects | unchanged | unchanged |
| Tool handler throws | Tool message `{error}` | string (loop continues) | includes tool-error message | `null` |
| Tool handler returns a value JSON cannot represent (function, symbol, `BigInt`, cycle) | Tool message `{error}` | string (loop continues) | includes tool-error message | `null` |
| Tool arguments that are not valid JSON (the handler is not called) | Tool message `{error}` | string (loop continues) | includes tool-error message | `null` |
| Unknown tool name from model, or a declared tool with no handler | Tool message `{error}` | string (loop continues) | includes tool-error message | `null` |
| `maxToolRoundtrips` exceeded | `el.error` | `null` | rolled back for this send() | `Error` |
| Network failure, unparseable response, provider `buildRequest` throw | `el.error` | `null` | rolled back for this send() | `Error` (original `name` kept; in remote mode without the server's `stack`) |
| Provider HTTP 4xx / 5xx | `el.error` | `null` | user turn rolled back | `AiHttpError` |
| Provider reports an error inside the stream, after HTTP 200 | `el.error` | `null` | rolled back for this send() | `Error` named `AiStreamError` |
| Stream closes before the provider reported the end of the answer | `el.error` | `null` | rolled back for this send() | `Error` named `AiStreamError` |
| Non-`Error` thrown with numeric `status` + `statusText` (a `Response`, an HTTP-error class, …) | `el.error` | `null` | rolled back for this send() | `AiHttpError` (plain projection) |
| Any other non-`Error` thrown value (a plain `{ code, message }`, a string, `Object.create(null)`, …) | `el.error` | `null` | rolled back for this send() | `Error` (an object's string `message` and `name` kept; otherwise `String(value)`, or `"<unstringifiable thrown value>"`) |
| Abort (`abort()`, a new `send()`, or assigning `messages`) | Neither (control signal) | `null` | rolled back (an assignment leaves exactly the assigned history) | `null` (**not set**) |
| Remote `abort()` while `send()` still waits for a `provider` ack (the call is never sent) | Neither (control signal) | `null` | unchanged | unchanged |
| Element removed during `send()` — local mode | Neither (it aborts the request) | `null` | rolled back | `null` (**not set**) |
| Element removed during `send()` — remote mode, wherever the call is: running on the server, queued before the initial sync, or still waiting for a `provider` ack | `el.error` (transport failure) | `null` | — (the synced state is dropped with the connection) | `Error` (`code: "WC_BINDABLE_DISPOSED"`) |
| Remote WebSocket connect / drop | `el.error` | (no in-flight send) / `null` | — | `Error` |
| Remote transport failure during `send()` (`WC_BINDABLE_TERMINAL_FAILURE` — a raw `DOMException` from the socket is its `cause` — / `_DISPOSED` / `_PRE_SYNC_QUEUE_FULL` / `_SYNC_TIMEOUT` / `_TIMEOUT`) | `el.error` | `null` | rolled back | `Error` (with that `code`) |
| Remote `provider` ack that fails the same way while `send()` waits for it — the call is never sent, and later calls are refused the same way until `provider` is set again | `el.error` | `null` | unchanged | `Error` (with that `code`) |
| Remote server-side validation error (thrown by the server's `AiCore.send()`) | Promise reject | rejects | unchanged | unchanged |
| Remote `send()` argument that is not JSON data (`Date`, `NaN`, class instance, …) | Promise reject (`WC_BINDABLE_INVALID_JSON_VALUE`) | rejects | unchanged | unchanged |
| Remote client / server protocol version mismatch, or a server whose `sync` response lacks the wire baseline (too old) | Promise reject (`WC_BINDABLE_PROTOCOL_ERROR`); later calls are transport failures (`WC_BINDABLE_TERMINAL_FAILURE`) | rejects | unchanged | unchanged |

### Quick rule of thumb

- **Bind `el.error`** for everything the user can't fix by changing call-site arguments — HTTP failures, roundtrip exhaustion, WebSocket drop, remote transport glitches.
- **`try / catch`** around `send()` only if you're dispatching unvalidated options from UI, or you deploy in remote mode and want to distinguish server-side business errors (reject) from transport glitches (`el.error`, resolves `null`).
- **Tool handler errors never reach your code.** They're scoped to the tool-use loop — the model sees them and recovers. If you need handler failures as a caller signal, either re-throw out of the loop yourself (by NOT using the built-in loop — invoke tools manually) or listen to `ai-agent:tool-call-completed` for observability.

### Failures inside a stream

A streaming request can fail after the provider has answered `200`. Both cases below end the `send()` the way an HTTP error does: it resolves to `null`, the messages of this `send()` are rolled back, and `error` holds an `Error` whose `name` is `"AiStreamError"`. `content` keeps the text that had arrived; it is not an answer and is not stored in `messages`.

| Case | What arrived | `error.message` ends with |
|---|---|---|
| The provider reports an error in the stream | Anthropic's `event: error` (`overloaded_error`, …); an `{ "error": … }` chunk from OpenAI, Azure or Gemini; a custom provider's chunk with `error` | `The provider reported an error in the stream: <type>: <message>` |
| The stream is cut off | The body closes with no end marker (`[DONE]`, `message_stop`) and no finish reason on any chunk: a proxy or gateway that gave up, a server that stopped | `The response stream ended before the provider reported the end of the answer.` |

- **Either sign of an end is enough.** A `finish_reason` without `[DONE]` (some OpenAI-compatible servers) and `[DONE]` without a `finish_reason` are both complete streams. Gemini has no end marker; its finish reason is the sign.
- **A broken connection is a network failure, as before**: `error` holds the `fetch` error (a `TypeError`).
- **A tool call cut off mid-arguments is covered.** No handler runs and nothing is sent back to the model; the `send()` fails.
- **Nothing is retried** (see [Retry and backoff](#retry-and-backoff)). Anthropic's in-stream `overloaded_error` is the same condition as an HTTP 529: retry it like one.
- **A prompt Gemini blocks before producing a candidate is a refusal, not a cut-off stream.** `promptFeedback.blockReason` is reported as `finishReason` `"safety"` (or `"other"`), with empty content; see [Safety refusals are not errors](#safety-refusals-are-not-errors).

Versions up to 0.6.0 resolved `send()` with whatever text had arrived and stored it as the assistant's answer, with `error` and `finishReason` both `null`.

### When `error` changes

- **`el.error` is the value of the last `ai-agent:error` event**, in local and remote mode, whether the error came from the request or from the element itself (a refused `provider`, a rejection reported for `trigger` or a click). Reading the property and binding the event give the same answer.
- **A `send()` that starts resets `error` to `null`**, whatever it held. A `send()` refused by validation does not start, so it resets nothing.
- **Correcting the `provider` attribute clears the error an invalid one had set**, and `send()` works again.
- **An abort never sets it** and never clears it.

Versions up to 0.6.0 kept an element-level error in `el.error` in local mode until `provider` was set again, while the events went on reporting `null` after the next successful `send()`.

### Safety refusals are not errors

When a model declines to produce a response for policy reasons, the provider returns **HTTP 200** with the refusal text (or an empty body) as a normal assistant turn:

| Provider | Signal |
|---|---|
| OpenAI / Azure | `choices[0].finish_reason` = `"content_filter"`; may also include a `refusal` field on the message |
| Anthropic | `stop_reason` = `"refusal"` (Claude 3.5+) or refusal text in the content block |
| Google (Gemini) | `candidates[0].finishReason` = `"SAFETY"` with `safetyRatings[]` attached; for a blocked prompt, `promptFeedback.blockReason` and no candidate |

These **do not populate `el.error`** — the request succeeded. `content` holds the refusal text (or `""` on hard blocks), `messages` gets the refusal as an `{ role: "assistant", content: "...", finishReason: "safety" }` entry, `el.finishReason` becomes `"safety"`, and `send()` resolves normally. Branch the UI off `el.finishReason` (see [Reading why an answer ended](#reading-why-an-answer-ended)), or off `finishReason` on the stored assistant message:

```ts
const last = el.messages.at(-1);
if (last?.role === "assistant" && last.finishReason === "safety") {
  showRefusalBanner();        // "This request was declined."
} else {
  renderAssistantBubble(last);
}
```

`finishReason` is normalized across providers to one of `"stop" | "length" | "tool_use" | "safety" | "other"` (see [AiFinishReason](#typescript-types) for the full per-provider mapping). Safety-adjacent Gemini values (`RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `LANGUAGE`) all collapse to `"safety"` because UI branching is the same for them; consumers needing per-category triage (e.g. "recitation vs. safety classifier" for compliance logging) must subclass the provider or tag at the proxy layer.

`AiHttpError` is still the right channel when the consumer wants a refusal to *fail* rather than *succeed*. Pattern:

- **Proxy-layer tagging.** Read `candidates[0].finishReason` / `choices[0].finish_reason` server-side; on safety values, respond with `422` + `X-Finish-Reason: safety` so the browser sees an `AiHttpError` instead of a normal assistant turn. Use this when the UI cannot render a refusal in-line and should instead surface the bounce like any other 4xx.

`finishReason` is absent on assistant messages whose turn reported no explicit reason (rare — most providers always set one), and absent on user / system / tool messages. History assigned programmatically via `core.messages = [...]` preserves `finishReason` when present; the validator does not require it.

### Reading why an answer ended

An answer cut off at the token limit is not an error either: `error` stays `null`, `content` holds the text up to the cut, and `send()` resolves with it. The `finishReason` output tells these cases apart without reading `messages`:

```ts
const text = await el.send();
if (el.finishReason === "length") {
  // Cut off at max-tokens. Asking the model to "fix" the incomplete text
  // would be cut off at the same place: raise max-tokens or shorten the task.
} else if (el.finishReason === "safety") {
  showRefusalBanner();
}
```

| When | `finishReason` |
|---|---|
| Before the first answer | `null` |
| A `send()` starts | reset to `null` (with `usage`) |
| A `send()` is running, including the intermediate turns of a tool-use loop | `null` — the `"tool_use"` of an intermediate turn is recorded on its `messages` entry only |
| A `send()` completes with an answer | that answer's reason, the same value as its `messages` entry; `null` when the provider reported none. Set **before** `loading` turns `false`, so a `loading` listener can read it |
| A `send()` is aborted or fails (`error` set) | stays `null`: the history is rolled back and nothing was answered |
| `messages` is assigned | unchanged — it describes the last `send()`, not the history |

It is a declared output (`ai-agent:finish-reason-changed`), so it binds like `usage`, and in [remote mode](#remote-mode) it arrives as its own small update instead of inside the whole history.

> **Remote mode and version skew.** `finishReason` was added to `AiCore.wcBindable` after 0.4.0, so the declaration fingerprint differs between a page and a server that are on different sides of that change. Both combinations keep working, with the development-only fingerprint warning: a newer page against an older server reads `finishReason` as `null` at all times; an older page against a newer server ignores the property (and logs `ignored update for undeclared property "finishReason"` in development). Upgrade both sides together to get the value and silence the warning.

## Design Notes

- `content`, `messages`, `usage`, `loading`, `streaming`, and `error` are **output state**
- `prompt`, `trigger`, `provider`, `model` are **input / command surface**
- `trigger` is intentionally one-way: writing `true` executes send, reset emits completion. **Ordering with `prompt`.** `trigger` reads `el.prompt` synchronously at the moment it is set to `true`, so `prompt` must be assigned *before* `trigger` when using the JS API:
  ```js
  el.prompt = "...";
  el.trigger = true;   // reads el.prompt now
  ```
  Writing `trigger = true` with an empty / unset `prompt` sends nothing — `AiCore.send()` rejects synchronously with `"prompt is required"`, and the trigger flag flips back to `false`. `trigger` is a fire-and-forget command surface, not a promise, so the rejection has no caller to go to: it is put on `el.error` (with an `ai-agent:error` event), like any other refusal of a `send()` that `trigger` started. Every refused `trigger` reports, also while an earlier error is still showing, and the next `send()` that starts clears it (see [When `error` changes](#when-error-changes)). For cases where the prompt source is itself async (e.g. a promise chain), set `prompt` inside the async callback and then flip `trigger`, or call `el.send()` directly so the caller sees the rejection. In HTML attributes, order of `prompt` assignment vs. `trigger` depends on how the framework / binding applies the mapping; bind `prompt` through a JS property (rather than an attribute) so assignment order is under your control
- `trigger` reads `true` while a `send()` it started is running, and falls back to `false` (with `ai-agent:trigger-changed`) when the last such `send()` has settled. Writing `true` twice starts two sends — the second aborts the first — and `trigger` stays `true` until the second is done. Writing `false` is ignored at all times: it does not abort; call `abort()` for that
- `content` updates are batched via `requestAnimationFrame` — each rAF cycle emits at most one `ai-agent:content-changed` event, limiting DOM updates to ~60fps even under high-throughput streaming
- on error, the user message is removed from history to keep it clean for retry
- a new `send()` automatically aborts any in-flight request, and so does assigning `messages`. An abort takes the aborted call's messages out of the history before it returns, and does not wait for the network or a tool handler
- the provider and `providerOptions` of a `send()` are the ones set when it was called; changing them, or setting an invalid `provider`, does not touch a request already running
- there is no built-in timeout: a `send()` runs until it completes, fails or is aborted (see [Retry and backoff](#retry-and-backoff))
- a stream that reports an error, or closes before the provider reported its end, is a failed `send()` (`AiStreamError`), never a short answer (see [Failures inside a stream](#failures-inside-a-stream))
- `messages` is both readable (output state) and writable (for history reset/restore)
- `system` attribute takes priority over `<ai-message kind="system">`
- Anthropic's `max_tokens` defaults to 4096 if not specified
- Google (Gemini) uses distinct endpoints for streaming (`:streamGenerateContent?alt=sse`) vs non-streaming (`:generateContent`); the `assistant` role is translated to `model` on the wire; there is no `[DONE]` sentinel: `candidates[0].finishReason` marks the answer as complete and the stream is read until the server closes it; multimodal image input is accepted as `data:` URLs (http(s) URLs throw at `buildRequest`); a server-supplied `functionCall.id` is preserved verbatim for Vertex AI parallel-call disambiguation, with a synthetic `gemini:<name>:<counter>` id used internally as fallback and stripped before serialization
- tool use runs an auto-loop inside `AiCore.send()`: handlers execute in parallel via `Promise.all`, results are appended as `role: "tool"` messages, and the loop re-fetches until the model stops requesting tools or `maxToolRoundtrips` (default 10) is hit
- handler errors, results JSON cannot represent, unparseable arguments and unknown tool names are captured into the tool message payload so the model can recover, instead of rejecting `send()` — only `maxToolRoundtrips` exhaustion and abort end the loop
- `registerTool(name, handler)` provides a process-wide registry that `AiCore` consults when `tool.handler` is absent — this is how remote mode resolves handlers after the Shell strips functions from the wire payload
- `responseSchema` constrains the final response to a JSON object: each provider gets the schema unchanged in its own field (OpenAI/Azure `response_format`, Google `responseSchema`, Anthropic `output_config.format`), and the JSON comes back as the answer text, streaming included. Mutually exclusive with `tools`.
- `<ai-message kind="user|assistant">` children seed the initial `messages` history for few-shot templates, once per element and at the latest before the first `send()`; `kind="system"` children continue to flow through `_collectSystem()` into `options.system` on each send. Seeding is skipped once `messages` has been assigned (`[]` and a state store's initial value included) and in remote mode (server-owned state). The attribute is `kind`, not `role` (which collides with the W3C `HTMLElement.role` ARIA reflection).
- multimodal input widens `AiMessage.content` from `string` to `string | AiContentPart[]`; only `user` messages carry mixed parts on the wire (assistant/system/tool with array content are flattened to concatenated text). Google (Gemini) accepts only `data:` URLs for images — http(s) URLs throw at `buildRequest` with a clear message, rather than letting the API return a cryptic 400.
- stored assistant messages carry a normalized `finishReason` (`"stop" | "length" | "tool_use" | "safety" | "other"`) — providers map their native `finish_reason` / `stop_reason` / `finishReason` vocabularies into this union; unknown values collapse to `"other"` so the field stays forward-compatible. Safety refusals reach the consumer through this field, not through `el.error` (see [Error contract §Safety refusals](#safety-refusals-are-not-errors))
- `AiMessage.providerHints` is a namespaced passthrough for provider-specific wire fields (Anthropic prompt caching via `providerHints.anthropic.cacheControl`; see [Provider details §Provider hints](#provider-hints)). Other providers silently ignore unknown namespaces, so the same history is safe to flow through any provider without per-site shaping
- `providerOptions` is the way to send a provider's own request fields (Anthropic `thinking` / `output_config.effort`, a beta header). It is a property of the Core and of a local-mode element, not a `send` option and not declared: a remote client has no path to it. It only adds to the request the provider built (see [Provider-specific request fields](#provider-specific-request-fields-provideroptions))
- no provider SDK required — all providers use `fetch` + `ReadableStream` + SSE parsing directly

## License

MIT
