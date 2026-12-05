// Shared WebSocket server for the remote-mode examples.
//
// CSBC Case B1: `AiCore` runs here, on the server. Each browser-side
// <ai-agent> drives its own Core over WebSocket through RemoteCoreProxy
// (client) <-> RemoteShellProxy (server). The provider API key lives only
// in this process's environment and never reaches the browser.
//
// `AiCore` itself runs unchanged on the server; the glue is RemoteShellProxy +
// WebSocketServerTransport from `@wc-bindable/remote`, plus
// `withoutThrowInternals` so that no server stack trace reaches the browser
// even though the shell includes it for the server log.
// Server code imports from `@csbc-dev/ai-agent/server`: the default entry
// also defines the custom elements, which extend `HTMLElement` and cannot
// load in Node.
import { WebSocketServer } from "ws";
import { RemoteShellProxy, WebSocketServerTransport } from "@wc-bindable/remote";
import { AiCore, withoutThrowInternals } from "@csbc-dev/ai-agent/server";

const port = Number(process.env.PORT ?? 8080);
const provider = process.env.AI_PROVIDER || "openai";
const model = process.env.AI_MODEL || "";
const apiKey = process.env.AI_API_KEY || "";
const baseUrl = process.env.AI_BASE_URL || "";
const system = process.env.AI_SYSTEM || "";

// AiCore subclass that injects provider credentials server-side.
//
// In remote mode <ai-agent> does not forward api-key / base-url to the
// server by default, so the `options` arriving from the browser carry no
// credential fields. We set them here from server env. We also
// pin `model` and `system` when configured, so the browser value (which is
// not trusted) cannot pick a costlier model or replace the system prompt.
class ServerAiCore extends AiCore {
  // `provider` is a wcBindable *input*: the client's `<ai-agent provider=...>`
  // is mirrored to the server-side Core via the remote proxy and would reach
  // AiCore's `provider` setter. Pin it to the server's env provider so a client
  // cannot switch providers and have the single server-held AI_API_KEY (issued
  // for one provider) sent to a different one. Ignoring the incoming value here
  // is the security boundary; the connection handler still sets the env value
  // explicitly below.
  set provider(_clientValue) {
    super.provider = provider;
  }
  get provider() {
    return super.provider;
  }

  async send(prompt, options) {
    // `provider` is intentionally absent here: it is not part of `options`
    // (AiCore reads it from the `provider` property, not the request) and the
    // setter above already pins it to the server's env provider. We only need
    // to override the credential / model / system fields that *do* travel in
    // `options` from the (untrusted) client.
    return super.send(prompt, {
      ...options,
      apiKey,
      // `baseUrl` is the *destination* of the server-held `apiKey`, so it must
      // be locked to the same trust boundary as the key itself — never fall
      // back to the (untrusted) client value. Otherwise, with AI_API_KEY set
      // but AI_BASE_URL empty, a client could send baseUrl=https://attacker/v1
      // and have the real key delivered to an attacker-controlled endpoint.
      // This is why it differs from `model`/`system` below: those only affect
      // cost/behavior, not where the credential travels. Empty string lets the
      // provider fall back to its default endpoint (e.g. api.openai.com).
      // To allow client-supplied endpoints in production, validate against an
      // allowlist here instead of accepting an arbitrary value.
      baseUrl,
      model: model || options.model,
      system: system || options.system,
    });
  }
}

const wss = new WebSocketServer({ port, path: "/ai-agent" });

wss.on("connection", (ws) => {
  // One AiCore per connection — it owns conversation history, the in-flight
  // AbortController, and streaming state, and must not be shared across
  // sessions.
  const core = new ServerAiCore();
  core.provider = provider;

  // A call the server refuses — a send() the server-side AiCore rejects
  // (missing model, empty prompt, …) or a refused `provider` / `messages`
  // assignment — is answered with a `throw` reply. RemoteShellProxy leaves the
  // thrown error's `stack` and `cause` chain out of it by default
  // (@wc-bindable/remote >= 0.11). This server asks for both
  // (`includeStack` / `includeCause` below) so that `onThrow` can log them,
  // and `withoutThrowInternals`, the last hop before the wire, removes them
  // again: only `name`, `message` and `code` reach the browser. Never pass
  // those two options without the wrapper on a connection to a browser.
  const transport = withoutThrowInternals(new WebSocketServerTransport(ws), {
    onThrow: (error) => console.error("[ai-agent:server] call failed:", error),
  });
  // `logger` (a @wc-bindable/remote option) routes the shell's diagnostics —
  // dropped set/cmd frames, getter failures, send failures, and (since 0.10)
  // property updates dropped because a value is not a strict JsonValue —
  // through your own sink. AiCore keeps its state JSON-safe, so the last kind
  // only appears if a custom Core / provider emits e.g. a Date or a class
  // instance. A structured logger (pino/winston) slots in here in production;
  // this example just prefixes console. The server also emits a declaration
  // fingerprint on every sync so a client running a mismatched
  // @csbc-dev/ai-agent version is detected client-side instead of failing per
  // message — no code change needed for that.
  const shell = new RemoteShellProxy(core, transport, {
    logger: {
      warn: (msg, ...rest) => console.warn(`[ai-agent:server] ${msg}`, ...rest),
      error: (msg, ...rest) => console.error(`[ai-agent:server] ${msg}`, ...rest),
    },
    // For onThrow's log only: withoutThrowInternals strips both (see above).
    includeStack: true,
    includeCause: true,
  });

  // Log failures with the original exception — its class, stack, `cause`
  // (e.g. the socket error behind Node's `TypeError: fetch failed`) and extra
  // fields; for a provider HTTP error, an `AiHttpError` whose `cause` holds the
  // status / body. The browser only receives `core.error`'s JSON-safe
  // snapshot; `core.originalError` is not declared in wcBindable, so it is
  // never sent. It is set before `ai-agent:error` fires, and is null when
  // the event reports a cleared error (every send() starts by clearing it).
  core.addEventListener("ai-agent:error", () => {
    const err = core.originalError;
    if (err) console.error("[ai-agent:server] request failed:", err);
  });

  ws.on("close", () => {
    core.abort();    // cancel any in-flight inference
    shell.dispose(); // unbind and release the Core
  });
});

console.log(`[ai-agent] remote Core listening on ws://localhost:${port}/ai-agent`);
console.log(`[ai-agent] provider=${provider} model=${model || "(client-supplied)"}`);
if (!apiKey && !baseUrl) {
  console.warn(
    "[ai-agent] neither AI_API_KEY nor AI_BASE_URL is set — " +
      "set one in .env (see .env.example) or requests will fail.",
  );
}
