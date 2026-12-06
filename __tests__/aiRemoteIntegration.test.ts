/**
 * Remote integration tests
 *
 * End-to-end: Ai Shell → RemoteCoreProxy → mock transport → RemoteShellProxy → AiCore → fetch (mocked)
 *
 * Unlike the unit tests in aiRemote.test.ts (which verify individual branches),
 * these tests exercise full request/response cycles and verify that the
 * client-side Shell and server-side Core stay consistent throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type {
  ClientTransport,
  ServerTransport,
  ClientMessage,
  ServerMessage,
} from "@wc-bindable/remote";
import { RemoteShellProxy } from "@wc-bindable/remote";
import { Ai } from "../src/components/Ai";
import { AiCore } from "../src/core/AiCore";
import { OpenAiProvider } from "../src/providers/OpenAiProvider";
import { registerComponents } from "../src/registerComponents";
import { setConfig, resetConfig } from "../src/config";

registerComponents();

// ---------------------------------------------------------------------------
// Transport helpers
// ---------------------------------------------------------------------------

/**
 * Every frame is JSON round-tripped at the boundary, exactly like a real
 * WebSocket (SPEC-extensions.md § Design invariants, invariant 3: transports
 * MUST serialize so every transport presents the same view). A by-reference
 * mock would let an Error / class instance reach the other side intact and
 * hide wire-shape regressions. `clientSent` records the decoded client →
 * server frames so tests can assert what actually crossed the wire.
 */
function createMockTransportPair(options: {
  rewriteServerMessage?: (msg: ServerMessage) => ServerMessage | null;
} = {}): {
  client: ClientTransport;
  server: ServerTransport;
  clientSent: ClientMessage[];
  closeClient: () => void;
} {
  let clientHandler: ((msg: ServerMessage) => void) | null = null;
  let serverHandler: ((msg: ClientMessage) => void) | null = null;
  let clientCloseHandler: (() => void) | null = null;
  const clientSent: ClientMessage[] = [];
  const wire = <T>(msg: T): T => JSON.parse(JSON.stringify(msg));

  const client: ClientTransport = {
    send: (msg) => {
      const decoded = wire(msg);
      clientSent.push(decoded);
      if (serverHandler) Promise.resolve().then(() => serverHandler!(wire(msg)));
    },
    onMessage: (handler) => { clientHandler = handler; },
    // `closeClient` stands in for the WebSocket closing under the proxy.
    onClose: (handler) => { clientCloseHandler = handler; },
  };

  const server: ServerTransport = {
    send: (msg) => {
      // `rewriteServerMessage` stands in for a different producer (another
      // protocol version, a legacy server) or a server that never answers
      // `sync` (return null to drop the frame).
      const decoded = options.rewriteServerMessage
        ? options.rewriteServerMessage(wire(msg))
        : wire(msg);
      if (decoded && clientHandler) Promise.resolve().then(() => clientHandler!(decoded));
    },
    onMessage: (handler) => { serverHandler = handler; },
  };

  return { client, server, clientSent, closeClient: () => clientCloseHandler?.() };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Wait long enough for async transport + Core processing to settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await flush();
}

// ---------------------------------------------------------------------------
// Response factories
// ---------------------------------------------------------------------------

function jsonResponse(body: any, status = 200): Response {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: null,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function sseData(data: string): string {
  return `data: ${data}\n\n`;
}

function streamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "OK",
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    body: stream,
    json: () => Promise.reject(new Error("streaming")),
    text: () => Promise.reject(new Error("streaming")),
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/**
 * `deferConnect` leaves the client unconnected so a test can put the server
 * Core into a state first and then observe it through the initial `sync`
 * (which reads `core[name]` directly) instead of through an `update` (which
 * reads the event detail). `shellWarnings` collects RemoteShellProxy's
 * logger output — a non-JsonValue property value is reported there as a
 * dropped update / dropped sync value.
 */
function createRemoteAi(options: {
  deferConnect?: boolean;
  rewriteServerMessage?: (msg: ServerMessage) => ServerMessage | null;
} = {}): {
  el: Ai;
  core: AiCore;
  shell: RemoteShellProxy;
  clientSent: ClientMessage[];
  shellWarnings: string[];
  connect: () => void;
  closeTransport: () => void;
  cleanup: () => void;
} {
  const core = new AiCore();
  const { client, server, clientSent, closeClient } = createMockTransportPair({
    rewriteServerMessage: options.rewriteServerMessage,
  });
  const shellWarnings: string[] = [];
  const shell = new RemoteShellProxy(core, server, {
    logger: {
      warn: (msg: string) => { shellWarnings.push(msg); },
      error: (msg: string) => { shellWarnings.push(msg); },
    },
  });

  const el = document.createElement("ai-agent") as Ai;
  const connect = () => { (el as any)._connectRemote(client); };
  if (!options.deferConnect) connect();

  return {
    el,
    core,
    shell,
    clientSent,
    shellWarnings,
    connect,
    closeTransport: closeClient,
    cleanup: () => {
      shell.dispose();
      el.remove();
    },
  };
}

function sentSendArgs(clientSent: ClientMessage[]): unknown[] {
  const cmd = clientSent.filter(
    (m): m is Extract<ClientMessage, { type: "cmd" }> => m.type === "cmd" && m.name === "send",
  ).at(-1);
  if (!cmd) throw new Error("no send cmd was put on the wire");
  return cmd.args;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Remote integration", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    document.body.innerHTML = "";
  });

  const wireKinds = (sent: ClientMessage[]): string[] =>
    sent.map(m => (m.type === "sync" ? "sync" : `${m.type}:${m.name}`));

  function hangingFetchUntilAbort(): void {
    fetchSpy.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      (init as RequestInit).signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    }));
  }

  // -----------------------------------------------------------------------
  // Non-streaming full cycle
  // -----------------------------------------------------------------------
  describe("非ストリーミング完全サイクル", () => {
    it("send → API応答 → 状態反映 → 会話履歴が一貫している", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "Hello from server!" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));

      const { el, core, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";

      el.prompt = "Hi there";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;

      // 全イベントを記録
      const events: Array<{ name: string; value: any }> = [];
      for (const prop of Ai.wcBindable.properties) {
        el.addEventListener(prop.event, (e: Event) => {
          events.push({ name: prop.name, value: (e as CustomEvent).detail });
        });
      }

      const result = await el.send();
      await settle();

      // 返り値
      expect(result).toBe("Hello from server!");

      // クライアント側の状態がサーバーと一致
      expect(el.content).toBe("Hello from server!");
      expect(el.loading).toBe(false);
      expect(el.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
      expect(el.error).toBeNull();

      // 会話履歴が正しい
      expect(el.messages).toEqual([
        { role: "user", content: "Hi there" },
        { role: "assistant", content: "Hello from server!" },
      ]);

      // サーバー側と同期
      expect(core.content).toBe("Hello from server!");
      expect(core.messages).toEqual(el.messages);

      // loading の遷移が記録されている (true → false)
      const loadingEvents = events.filter(e => e.name === "loading");
      expect(loadingEvents.some(e => e.value === true)).toBe(true);
      expect(loadingEvents[loadingEvents.length - 1].value).toBe(false);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // Streaming full cycle
  // -----------------------------------------------------------------------
  describe("ストリーミング完全サイクル", () => {
    it("ストリーミングチャンクがリアルタイムでクライアントに到達する", async () => {
      const chunks = [
        sseData('{"choices":[{"delta":{"content":"Hello"}}]}'),
        sseData('{"choices":[{"delta":{"content":" world"}}]}'),
        sseData('{"choices":[{"delta":{}}],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}'),
        sseData("[DONE]"),
      ];
      fetchSpy.mockResolvedValueOnce(streamResponse(chunks));

      const { el, core, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.prompt = "Stream test";
      el.setAttribute("model", "gpt-4o");

      const contentSnapshots: string[] = [];
      el.addEventListener("ai-agent:content-changed", (e: Event) => {
        contentSnapshots.push((e as CustomEvent).detail);
      });

      const result = await el.send();
      await settle();

      expect(result).toBe("Hello world");
      expect(el.content).toBe("Hello world");
      expect(el.streaming).toBe(false);
      expect(el.loading).toBe(false);
      expect(el.usage).toEqual({ promptTokens: 8, completionTokens: 4, totalTokens: 12 });

      // content-changed が複数回発火している（中間更新 + 最終値）
      expect(contentSnapshots.length).toBeGreaterThanOrEqual(1);
      expect(contentSnapshots[contentSnapshots.length - 1]).toBe("Hello world");

      // 会話履歴
      expect(el.messages).toEqual([
        { role: "user", content: "Stream test" },
        { role: "assistant", content: "Hello world" },
      ]);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // Multiple sends — conversation accumulation
  // -----------------------------------------------------------------------
  describe("複数回sendによる会話履歴の蓄積", () => {
    it("連続sendで会話履歴が正しく蓄積される", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({
          choices: [{ message: { content: "Reply 1" } }],
        }))
        .mockResolvedValueOnce(jsonResponse({
          choices: [{ message: { content: "Reply 2" } }],
        }));

      const { el, core, cleanup } = createRemoteAi();
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;

      // 1回目
      el.prompt = "First";
      await el.send();
      await settle();

      expect(el.messages).toEqual([
        { role: "user", content: "First" },
        { role: "assistant", content: "Reply 1" },
      ]);

      // 2回目
      el.prompt = "Second";
      await el.send();
      await settle();

      expect(el.messages).toEqual([
        { role: "user", content: "First" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Second" },
        { role: "assistant", content: "Reply 2" },
      ]);

      // サーバー側と一致
      expect(core.messages).toEqual(el.messages);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // History reset via messages setter
  // -----------------------------------------------------------------------
  describe("messagesセッターによる履歴リセット", () => {
    it("クライアントからの履歴クリアがサーバーに反映される", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "Hi" } }],
      }));

      const { el, core, cleanup } = createRemoteAi();
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hello";

      await el.send();
      await settle();
      expect(core.messages).toHaveLength(2);

      // クライアントから履歴をクリア
      el.messages = [];
      await settle();

      expect(core.messages).toEqual([]);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // HTTP error
  // -----------------------------------------------------------------------
  describe("HTTPエラーのハンドリング", () => {
    it("APIエラーがクライアント側のerrorプロパティに反映される", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse("Unauthorized", 401));

      const { el, core, cleanup } = createRemoteAi();
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Fail test";

      const errorEvents: any[] = [];
      el.addEventListener("ai-agent:error", (e: Event) => {
        errorEvents.push((e as CustomEvent).detail);
      });

      const result = await el.send();
      await settle();

      expect(result).toBeNull();
      expect(el.loading).toBe(false);
      expect(el.error).not.toBeNull();
      expect(el.error.status).toBe(401);

      // エラー時はユーザーメッセージが履歴から除去される
      expect(el.messages).toEqual([]);
      expect(core.messages).toEqual([]);

      // エラーイベントがクライアント側で発火している
      expect(errorEvents.length).toBeGreaterThanOrEqual(1);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // Abort mid-request
  // -----------------------------------------------------------------------
  describe("リクエスト中のabort", () => {
    it("abort()がサーバー側のリクエストをキャンセルする", async () => {
      // サーバー側fetchがabortされるまで解決しない
      fetchSpy.mockImplementationOnce((_url, init) => {
        return new Promise((_resolve, reject) => {
          (init as RequestInit).signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      });

      const { el, core, cleanup } = createRemoteAi();
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Abort test";

      const sendPromise = el.send();
      await settle();

      // サーバー側Coreを直接abort（リモートinvokeはfire-and-forget的に届く）
      core.abort();
      await settle();

      const result = await sendPromise;
      await settle();

      expect(result).toBeNull();
      expect(el.loading).toBe(false);
      // abort時はユーザーメッセージが除去される
      expect(el.messages).toEqual([]);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // Anthropic provider via remote
  // -----------------------------------------------------------------------
  describe("Anthropicプロバイダ経由のストリーミング", () => {
    it("Anthropic SSE形式のストリーミングが正しく処理される", async () => {
      const chunks = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Bonjour"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" le monde"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":8}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ];
      fetchSpy.mockResolvedValueOnce(streamResponse(chunks));

      const { el, core, cleanup } = createRemoteAi();
      await settle();

      core.provider = "anthropic";
      el.prompt = "Say hello in French";
      el.setAttribute("model", "claude-sonnet-4-20250514");

      const result = await el.send();
      await settle();

      expect(result).toBe("Bonjour le monde");
      expect(el.content).toBe("Bonjour le monde");
      expect(el.usage).toEqual({ promptTokens: 20, completionTokens: 8, totalTokens: 28 });
      expect(el.streaming).toBe(false);
      expect(el.loading).toBe(false);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // system message collection
  // -----------------------------------------------------------------------
  describe("systemメッセージの収集", () => {
    it("system属性がリモートsendのオプションに含まれる", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "OK" } }],
      }));

      const { el, core, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.setAttribute("system", "You are a pirate.");
      el.stream = false;
      el.prompt = "Hello";

      await el.send();
      await settle();

      // fetchに渡されたbodyにsystemメッセージが含まれる
      const [, init] = fetchSpy.mock.calls[0];
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.messages[0]).toEqual({ role: "system", content: "You are a pirate." });

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // trigger integration
  // -----------------------------------------------------------------------
  describe("trigger経由の完全サイクル", () => {
    it("trigger=true → send → 結果反映 → trigger=false の一連の流れ", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "Triggered response" } }],
      }));

      const { el, core, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Trigger test";

      const triggerEvents: boolean[] = [];
      el.addEventListener("ai-agent:trigger-changed", (e: Event) => {
        triggerEvents.push((e as CustomEvent).detail);
      });

      el.trigger = true;
      expect(el.trigger).toBe(true);

      // コマンド配送 + 処理 + 結果配送 + finally
      await settle();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(el.trigger).toBe(false);
      expect(el.content).toBe("Triggered response");
      expect(triggerEvents).toContain(false);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // @wc-bindable/remote 0.10 strict JsonValue gate — regressions
  // -----------------------------------------------------------------------
  describe("@wc-bindable/remote 0.10 JsonValue要件の回帰", () => {
    function noDroppedValues(warnings: string[]): void {
      expect(warnings.filter(w => /dropped|not a JsonValue/.test(w))).toEqual([]);
    }

    // OpenAI-shaped tool-call turn with a fresh id each time, so the history
    // synced to the client stays valid for validateMessages (unique ids).
    function toolLoopFetch(): void {
      let n = 0;
      fetchSpy.mockImplementation(() => Promise.resolve(jsonResponse({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: `call_${n++}`, type: "function", function: { name: "loop", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        }],
      })));
    }

    it("オプション未設定（既定設定）のリモートsendが成功し、undefinedキーをwireに載せない", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "default ok" } }],
      }));

      const { el, core, clientSent, shellWarnings, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      // temperature / max-tokens / tools / toolChoice / maxToolRoundtrips /
      // responseSchema / responseSchemaName / stream-options are all unset.

      await expect(el.send()).resolves.toBe("default ok");
      await settle();

      const [prompt, options] = sentSendArgs(clientSent);
      expect(prompt).toBe("Hi");
      expect(Object.keys(options as object).sort()).toEqual(["model", "stream", "system"]);
      expect(el.error).toBeNull();
      expect(el.content).toBe("default ok");
      noDroppedValues(shellWarnings);

      cleanup();
    });

    it("設定済みのオプションは従来どおり転送され、tool handlerは剥がされる", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "configured ok" } }],
      }));

      const { el, core, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.temperature = 0.5;
      el.maxTokens = 64;
      el.streamOptions = "never";
      el.tools = [{ name: "lookup", description: "d", parameters: { type: "object" }, handler: () => "x" }];
      el.toolChoice = { name: "lookup" };
      el.maxToolRoundtrips = 3;
      el.responseSchemaName = "unused";
      el.prompt = "Hi";

      await expect(el.send()).resolves.toBe("configured ok");

      const [, options] = sentSendArgs(clientSent);
      expect(options).toEqual({
        model: "gpt-4o",
        stream: true,
        system: "",
        temperature: 0.5,
        maxTokens: 64,
        tools: [{ name: "lookup", description: "d", parameters: { type: "object" } }],
        toolChoice: { name: "lookup" },
        maxToolRoundtrips: 3,
        responseSchemaName: "unused",
        streamOptions: "never",
      });

      cleanup();
    });

    describe("非HTTPエラーがリモートでel.errorに届く", () => {
      it("update経路: ネットワーク障害", async () => {
        fetchSpy.mockRejectedValueOnce(new TypeError("Failed to fetch"));

        const { el, core, shellWarnings, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();

        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";

        await expect(el.send()).resolves.toBeNull();
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject({ name: "TypeError", message: "Failed to fetch" });
        expect(el.loading).toBe(false);
        expect(el.messages).toEqual([]);
        noDroppedValues(shellWarnings);

        cleanup();
      });

      it("update経路: maxToolRoundtrips超過（サーバー側handler）", async () => {
        toolLoopFetch();

        const { el, core, shellWarnings, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();

        core.provider = "openai";
        core.registerTool("loop", async () => ({ again: true }));
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.tools = [{ name: "loop", description: "loops", parameters: { type: "object" } }];
        el.maxToolRoundtrips = 1;
        el.prompt = "loop";

        await expect(el.send()).resolves.toBeNull();
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect((el.error as Error).message).toContain("maxToolRoundtrips (1) exceeded");
        expect(el.messages).toEqual([]);
        expect(el.loading).toBe(false);
        noDroppedValues(shellWarnings);

        cleanup();
      });

      it("sync経路: 接続前にサーバーCoreがネットワーク障害を保持している", async () => {
        fetchSpy.mockRejectedValueOnce(new TypeError("Failed to fetch"));

        const { el, core, shellWarnings, connect, cleanup } = createRemoteAi({ deferConnect: true });
        core.provider = "openai";
        await core.send("Hi", { model: "gpt-4o", stream: false });
        expect(core.error).toMatchObject({ name: "TypeError" });

        // sync は core.error を直接読む（宣言 getter を通らない）
        connect();
        document.body.appendChild(el);
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject({ name: "TypeError", message: "Failed to fetch" });
        noDroppedValues(shellWarnings);

        cleanup();
      });

      it("sync経路: 接続前にサーバーCoreがmaxToolRoundtrips超過を保持している", async () => {
        toolLoopFetch();

        const { el, core, shellWarnings, connect, cleanup } = createRemoteAi({ deferConnect: true });
        core.provider = "openai";
        await core.send("loop", {
          model: "gpt-4o",
          stream: false,
          maxToolRoundtrips: 1,
          tools: [{ name: "loop", description: "", parameters: {}, handler: async () => "again" }],
        });

        connect();
        document.body.appendChild(el);
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect((el.error as Error).message).toContain("maxToolRoundtrips (1) exceeded");
        noDroppedValues(shellWarnings);

        cleanup();
      });
    });

    describe("status/statusTextを持つ非Errorの例外がリモートでel.errorに届く", () => {
      class UpstreamHttpError {
        status = 429;
        statusText = "Too Many Requests";
        body = "slow down";
        retryAfter = 7;
        headers = new Map([["retry-after", "7"]]);
      }
      const cases: Array<{ label: string; thrown: () => unknown; expected: Record<string, unknown> }> = [
        {
          label: "Responseオブジェクト",
          thrown: () => new Response("upstream down", { status: 503, statusText: "Service Unavailable" }),
          expected: { status: 503, statusText: "Service Unavailable", body: "" },
        },
        {
          label: "Errorを継承しないHTTPエラークラス",
          thrown: () => new UpstreamHttpError(),
          expected: { status: 429, statusText: "Too Many Requests", body: "slow down", retryAfter: 7 },
        },
        {
          label: "undefinedキー入りのplain object",
          thrown: () => ({ status: 500, statusText: "Internal Server Error", body: "oops", retryAfter: undefined }),
          expected: { status: 500, statusText: "Internal Server Error", body: "oops" },
        },
      ];

      for (const { label, thrown, expected } of cases) {
        it(`update経路: ${label}`, async () => {
          fetchSpy.mockRejectedValueOnce(thrown());

          const { el, core, shellWarnings, cleanup } = createRemoteAi();
          document.body.appendChild(el);
          await settle();

          core.provider = "openai";
          el.setAttribute("model", "gpt-4o");
          el.stream = false;
          el.prompt = "Hi";

          await expect(el.send()).resolves.toBeNull();
          await settle();

          expect(el.error).not.toBeInstanceOf(Error);
          expect(el.error).toStrictEqual(expected);
          expect(el.loading).toBe(false);
          expect(el.messages).toEqual([]);
          noDroppedValues(shellWarnings);

          cleanup();
        });

        it(`sync経路: ${label}`, async () => {
          fetchSpy.mockRejectedValueOnce(thrown());

          const { el, core, shellWarnings, connect, cleanup } = createRemoteAi({ deferConnect: true });
          core.provider = "openai";
          await core.send("Hi", { model: "gpt-4o", stream: false });

          connect();
          document.body.appendChild(el);
          await settle();

          expect(el.error).toStrictEqual(expected);
          noDroppedValues(shellWarnings);

          cleanup();
        });
      }
    });

    describe("undefined値の任意フィールド（A3）", () => {
      it("messagesセッターの明示的undefinedフィールドは省いて送られ、サーバーに反映される", async () => {
        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();

        el.messages = [
          {
            role: "user",
            content: [{ type: "image", url: "https://example.com/a.png", mediaType: undefined }],
            toolCallId: undefined,
          },
          { role: "assistant", content: "seen", toolCalls: undefined, finishReason: undefined },
        ];
        await settle();

        const expected = [
          { role: "user", content: [{ type: "image", url: "https://example.com/a.png" }] },
          { role: "assistant", content: "seen" },
        ];
        const set = clientSent.find(m => m.type === "set" && m.name === "messages");
        expect(set && "value" in set ? set.value : undefined).toEqual(expected);
        expect(core.messages).toStrictEqual(expected);
        expect(el.messages).toStrictEqual(expected);
        expect(el.error).toBeNull();

        cleanup();
      });

      it("prompt parts / tools / responseSchema の明示的undefinedキーは省いてsendが成功する", async () => {
        fetchSpy
          .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "tools ok" } }] }))
          .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "{}" } }] }));

        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();

        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = [
          { type: "text", text: "describe" },
          { type: "image", url: "https://example.com/a.png", mediaType: undefined },
        ];
        el.tools = [{
          name: "lookup",
          description: "d",
          parameters: { type: "object", properties: { q: { type: "string", description: undefined } } },
        }];

        await expect(el.send()).resolves.toBe("tools ok");
        const [prompt, options] = sentSendArgs(clientSent) as [unknown, Record<string, unknown>];
        expect(prompt).toEqual([
          { type: "text", text: "describe" },
          { type: "image", url: "https://example.com/a.png" },
        ]);
        expect(options.tools).toEqual([
          { name: "lookup", description: "d", parameters: { type: "object", properties: { q: { type: "string" } } } },
        ]);

        el.tools = null;
        el.prompt = "structured";
        el.responseSchema = { type: "object", properties: { a: { type: "string", format: undefined } } };
        await expect(el.send()).resolves.toBe("{}");
        expect((sentSendArgs(clientSent)[1] as Record<string, unknown>).responseSchema).toEqual({
          type: "object", properties: { a: { type: "string" } },
        });

        cleanup();
      });

      it("JSONで表せない値（Date等）は送信前にWC_BINDABLE_INVALID_JSON_VALUEでrejectされる", async () => {
        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();

        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";
        el.responseSchema = { type: "object", default: new Date(0) };

        const sentBefore = clientSent.length;
        const error = await el.send().then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as { code?: string }).code).toBe("WC_BINDABLE_INVALID_JSON_VALUE");
        expect((error as Error).message).toMatch(/responseSchema\.default is Date/);
        // 何も送られず、transport errorとしても扱われない
        expect(clientSent.slice(sentBefore).some(m => m.type === "cmd")).toBe(false);
        expect(el.error).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();

        cleanup();
      });

      it("サーバー側でundefined入りの履歴をcore.messagesに入れてもupdate/syncでクライアントに届く", async () => {
        const history = [
          {
            role: "user" as const,
            content: [{ type: "image" as const, url: "https://example.com/a.png", mediaType: undefined }],
            providerHints: { anthropic: { cacheControl: { type: "ephemeral", ttl: undefined } } },
          },
        ];
        const normalized = [{
          role: "user",
          content: [{ type: "image", url: "https://example.com/a.png" }],
          providerHints: { anthropic: { cacheControl: { type: "ephemeral" } } },
        }];

        // update 経路
        const live = createRemoteAi();
        document.body.appendChild(live.el);
        await settle();
        live.core.messages = history;
        await settle();
        expect(live.el.messages).toStrictEqual(normalized);
        noDroppedValues(live.shellWarnings);
        live.cleanup();

        // sync 経路
        const late = createRemoteAi({ deferConnect: true });
        late.core.messages = history;
        late.connect();
        document.body.appendChild(late.el);
        await settle();
        expect(late.el.messages).toStrictEqual(normalized);
        noDroppedValues(late.shellWarnings);
        late.cleanup();
      });
    });
  });

  // -----------------------------------------------------------------------
  // Calls issued before the initial sync response (pre-sync)
  // -----------------------------------------------------------------------
  // SPEC-extensions.md § Pre-sync call state machine: setWithAck / invoke
  // issued before the first sync response MUST be queued and replayed in
  // caller order once that response has been processed. `<ai-agent>` issues
  // such calls whenever it is used right after connecting: a `provider`
  // attribute ack, `el.messages = [...]`, `send()`, `abort()`.
  describe("sync応答前の操作（pre-sync queue）", () => {
    it("接続直後のprovider / messages / sendはsync応答の処理後に呼び出し順で送られ、結果が一貫する", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "Answer" } }],
      }));

      const { el, core, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      // Everything below runs before the sync response can arrive.
      el.setAttribute("provider", "openai");
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.messages = [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
      ];
      el.prompt = "Follow-up";
      const result = el.send();

      // Nothing but the proxy's own sync request is on the wire yet.
      expect(wireKinds(clientSent)).toEqual(["sync"]);

      await expect(result).resolves.toBe("Answer");
      await settle();

      expect(wireKinds(clientSent)).toEqual(["sync", "set:provider", "set:messages", "cmd:send"]);
      // The send ran on a Core that already had the provider and the history.
      const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
      expect(body.messages).toEqual([
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Follow-up" },
      ]);
      const expected = [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Follow-up" },
        { role: "assistant", content: "Answer" },
      ];
      expect(el.messages).toEqual(expected);
      expect(core.messages).toEqual(expected);
      expect(el.content).toBe("Answer");
      expect(el.loading).toBe(false);
      expect(el.error).toBeNull();

      cleanup();
    });

    it("sync応答前に要素が外されたら、sendもabortもサーバーに届かずLLMへのリクエストは発行されない", async () => {
      hangingFetchUntilAbort();

      const { el, core, clientSent, cleanup } = createRemoteAi();
      core.provider = "openai"; // the server decides the provider
      document.body.appendChild(el);
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      const result = el.send();
      el.remove(); // e.g. an SPA route change right after triggering a send

      await expect(result).resolves.toBeNull();
      await settle();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(wireKinds(clientSent)).toEqual(["sync"]);
      expect(core.messages).toEqual([]);
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_DISPOSED");
      expect(el.loading).toBe(false);

      cleanup();
    });

    it("サーバーのdeclaration protocolが異なる場合、sync前に出したmessages / sendはサーバーで実行されない", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({
        choices: [{ message: { content: "must not run" } }],
      }));

      const { el, core, clientSent, cleanup } = createRemoteAi({
        rewriteServerMessage: (msg) => (msg.type === "sync" && msg.declarationFingerprint
          ? { ...msg, declarationFingerprint: { ...msg.declarationFingerprint, protocol: "wc-bindable-2" } }
          : msg),
      });
      core.provider = "openai";
      document.body.appendChild(el);
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.messages = [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
      ];
      el.prompt = "Hi";

      const error = await el.send().then(() => null, (e: unknown) => e);
      await settle();

      expect((error as { code?: string } | null)?.code).toBe("WC_BINDABLE_PROTOCOL_ERROR");
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_PROTOCOL_ERROR");
      // The client reported failure, so the server must not have acted.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(core.messages).toEqual([]);
      expect(wireKinds(clientSent)).toEqual(["sync"]);

      cleanup();
    });

    // @wc-bindable/remote 0.10 / 0.11 rejected only the set-ack, with
    // WC_BINDABLE_SET_ACK_UNSUPPORTED. Since 0.12 a sync response without
    // the wire baseline (setAck among it) is refused at the handshake, like
    // a declaration protocol mismatch: WC_BINDABLE_PROTOCOL_ERROR, and the
    // proxy enters its terminal state.
    it("setAckを広告しないサーバーのsync応答はhandshakeで拒否され、sync前のprovider変更は送られずWC_BINDABLE_PROTOCOL_ERRORでrejectされる", async () => {
      const { el, core, clientSent, cleanup } = createRemoteAi({
        rewriteServerMessage: (msg) => (msg.type === "sync"
          ? { ...msg, capabilities: { ...msg.capabilities, setAck: false } }
          : msg),
      });
      core.provider = "openai";
      document.body.appendChild(el);
      el.setAttribute("provider", "anthropic");
      await settle();

      // No id-bearing set reached a server that cannot acknowledge it
      // (CONFORMANCE.md vector 10), so the server's provider is what the
      // client says it is: unchanged.
      expect(clientSent.some(m => m.type === "set")).toBe(false);
      expect(core.provider).toBeInstanceOf(OpenAiProvider);
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_PROTOCOL_ERROR");

      // send() refuses instead of running on the server's previous provider:
      // a refused handshake is not a transport failure, so it rejects.
      el.setAttribute("model", "claude-sonnet-4-20250514");
      el.prompt = "Hi";
      await expect(el.send()).rejects.toMatchObject({ code: "WC_BINDABLE_PROTOCOL_ERROR" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(wireKinds(clientSent)).toEqual(["sync"]);

      cleanup();
    });

    it("sync応答前のsend → abortは呼び出し順のまま送られ、サーバー側の推論が中断される", async () => {
      hangingFetchUntilAbort();

      const { el, core, clientSent, cleanup } = createRemoteAi();
      core.provider = "openai";
      document.body.appendChild(el);
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      const result = el.send();
      el.abort();

      await expect(result).resolves.toBeNull();
      await settle();

      expect(wireKinds(clientSent)).toEqual(["sync", "cmd:send", "cmd:abort"]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(el.loading).toBe(false);
      expect(el.messages).toEqual([]);
      expect(core.messages).toEqual([]);
      expect(el.error).toBeNull();

      cleanup();
    });

    it("サーバーが応答しない間、send（timeoutMs: 0）は保留され続け、要素を外すとWC_BINDABLE_DISPOSEDでnullに決着する", async () => {
      fetchSpy.mockImplementation(() => new Promise<Response>(() => {}));

      const { el, shell, cleanup } = createRemoteAi();
      shell.dispose(); // the server never answers anything, sync included
      document.body.appendChild(el);
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      let settled = false;
      const result = el.send().finally(() => { settled = true; });

      await settle();
      expect(settled).toBe(false);

      el.remove();
      await expect(result).resolves.toBeNull();
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_DISPOSED");
      expect(el.loading).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      cleanup();
    });

    // The `sync` request has a deadline (syncTimeoutMs, 30 s) since
    // @wc-bindable/remote 0.11, and since 0.13 the calls made since connecting
    // reject with WC_BINDABLE_SYNC_TIMEOUT when it passes (0.11 / 0.12:
    // PROTOCOL_ERROR). The proxy then enters its terminal state. Under 0.10
    // there was no deadline; the `provider` ack's own 30 s timeout fired
    // instead, as a code-less TimeoutError.
    it("サーバーがsyncに応答しないまま30秒（syncTimeoutMs）が過ぎると、providerのackはWC_BINDABLE_SYNC_TIMEOUTになり、sendは送られずtransport failureとしてnullに決着する", async () => {
      vi.useFakeTimers();
      try {
        const { el, shell, clientSent, cleanup } = createRemoteAi();
        shell.dispose();
        document.body.appendChild(el);
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";
        let settled = false;
        const waiting = el.send().finally(() => { settled = true; }); // waits for the provider ack

        await vi.advanceTimersByTimeAsync(29_000);
        expect(el.error).toBeNull();
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject({ code: "WC_BINDABLE_SYNC_TIMEOUT" });
        // A sync timeout is a transport failure (_isTransportError), as for an
        // invoke: resolves null, the failure stays in `error`.
        await expect(waiting).resolves.toBeNull();
        // The provider change was never confirmed, so later calls still refuse
        // to run on the server's previous provider — the same way.
        await expect(el.send()).resolves.toBeNull();
        expect(el.error).toMatchObject({ code: "WC_BINDABLE_SYNC_TIMEOUT" });
        expect(clientSent.some(m => m.type === "cmd" && m.name === "send")).toBe(false);

        cleanup();
      } finally {
        vi.useRealTimers();
      }
    });

    it("サーバーがsyncに応答しないと、保留中のsend（timeoutMs: 0）も30秒でWC_BINDABLE_SYNC_TIMEOUTのtransport failureとしてnullに決着し、以後のsendはTERMINAL_FAILURE", async () => {
      vi.useFakeTimers();
      try {
        fetchSpy.mockImplementation(() => new Promise<Response>(() => {}));
        const { el, shell, clientSent, cleanup } = createRemoteAi();
        shell.dispose(); // the server never answers anything, sync included
        document.body.appendChild(el);
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";
        let settled = false;
        const result = el.send().finally(() => { settled = true; });

        await vi.advanceTimersByTimeAsync(29_000);
        expect(settled).toBe(false);
        expect(el.error).toBeNull();

        await vi.advanceTimersByTimeAsync(1_000);
        await expect(result).resolves.toBeNull();
        expect(el.error).toMatchObject({ code: "WC_BINDABLE_SYNC_TIMEOUT" });
        expect(el.loading).toBe(false);

        // The connection is unusable from here on (until the element is
        // re-attached): a later send() settles at once the same way.
        await expect(el.send()).resolves.toBeNull();
        expect(el.error).toMatchObject({ code: "WC_BINDABLE_TERMINAL_FAILURE" });
        expect(wireKinds(clientSent)).toEqual(["sync"]);
        expect(fetchSpy).not.toHaveBeenCalled();

        cleanup();
      } finally {
        vi.useRealTimers();
      }
    });

    it("providerのackのSYNC_TIMEOUTが別のエラーでel.errorから上書きされていれば、それで送れないsendはproviderのエラーをel.errorに戻す", async () => {
      vi.useFakeTimers();
      try {
        const { el, shell, cleanup } = createRemoteAi();
        shell.dispose();
        document.body.appendChild(el);
        el.setAttribute("provider", "openai");
        await vi.advanceTimersByTimeAsync(30_000);
        const providerTimeout = el.error;
        expect(providerTimeout).toMatchObject({ code: "WC_BINDABLE_SYNC_TIMEOUT" });

        // The proxy is in its terminal state after the sync timeout, so the
        // messages ack fails at once, with an error of its own.
        el.messages = [{ role: "user", content: "Earlier" }];
        await vi.advanceTimersByTimeAsync(0);
        expect(el.error).toMatchObject({ code: "WC_BINDABLE_TERMINAL_FAILURE" });
        expect(el.error).not.toBe(providerTimeout);

        const errors: unknown[] = [];
        el.addEventListener("ai-agent:error", e => errors.push((e as CustomEvent).detail));
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";
        await expect(el.send()).resolves.toBeNull();
        // `error` names what kept this call from being sent.
        expect(el.error).toBe(providerTimeout);
        expect(errors).toEqual([providerTimeout]);

        cleanup();
      } finally {
        vi.useRealTimers();
      }
    });

    // `preSyncBehavior: "eager"` wrote these calls to the socket at once up
    // to @wc-bindable/remote 0.12. 0.13 removed the mode; the setting is
    // deprecated and ignored (config.ts).
    it("config.remote.preSyncBehavior: \"eager\"（非推奨）は無視され、sync応答前の呼び出しはqueueと同じく保留されてから送られる", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setConfig({ remote: { preSyncBehavior: "eager" } });
      try {
        fetchSpy.mockResolvedValueOnce(jsonResponse({
          choices: [{ message: { content: "Answer" } }],
        }));

        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        const result = el.send();

        // Not written immediately: nothing but the proxy's own sync request.
        expect(wireKinds(clientSent)).toEqual(["sync"]);

        await expect(result).resolves.toBe("Answer");
        await settle();
        expect(wireKinds(clientSent)).toEqual(["sync", "set:provider", "cmd:send"]);
        expect(core.messages).toEqual([
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Answer" },
        ]);
        expect(el.messages).toEqual(core.messages);
        expect(el.error).toBeNull();

        cleanup();
      } finally {
        resetConfig();
        warnSpy.mockRestore();
      }
    });
  });

  // -----------------------------------------------------------------------
  // abort() while send() still waits for the `provider` acknowledgement
  // -----------------------------------------------------------------------
  // A remote send() waits for an in-flight `provider` setWithAck before it
  // invokes the server's `send`. An abort() in that window used to put the
  // `abort` command on the wire ahead of the `send` (a no-op on an idle
  // server), and the `send` then ran normally.
  describe("providerのack待ち中のabort()", () => {
    function answerFetch(content: string): void {
      fetchSpy.mockResolvedValue(jsonResponse({ choices: [{ message: { content } }] }));
    }

    for (const timing of ["sync後", "sync前"] as const) {
      it(`${timing}: ack待ちのsendはサーバーに送られず、ローカルのabortと同じくnullに決着する`, async () => {
        answerFetch("must not run");

        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        if (timing === "sync後") await settle();
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        const result = el.send(); // waits for the provider ack
        el.abort();

        await expect(result).resolves.toBeNull();
        await settle();

        expect(wireKinds(clientSent)).toEqual(["sync", "set:provider", "cmd:abort"]);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(core.provider).toBeInstanceOf(OpenAiProvider);
        expect(core.messages).toEqual([]);
        expect(el.messages).toEqual([]);
        expect(el.loading).toBe(false);
        expect(el.error).toBeNull();

        cleanup();
      });
    }

    it("ackが返らなくてもabort()の時点でnullに決着する", async () => {
      const { el, shell, clientSent, cleanup } = createRemoteAi();
      shell.dispose(); // the server never answers, sync included
      document.body.appendChild(el);
      el.setAttribute("provider", "openai");
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      let settled = false;
      const result = el.send().finally(() => { settled = true; });

      await settle();
      expect(settled).toBe(false);

      el.abort();
      await flush();
      expect(settled).toBe(true);
      await expect(result).resolves.toBeNull();
      expect(wireKinds(clientSent)).toEqual(["sync"]);
      expect(fetchSpy).not.toHaveBeenCalled();

      cleanup();
    });

    it("abort()直後の次のsendは中断されず、それだけがサーバーで実行される", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "Second answer" } }] }));

      const { el, core, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      el.setAttribute("provider", "openai");
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "First";
      const first = el.send();
      el.abort();
      el.prompt = "Second";
      const second = el.send(); // waits for the same provider ack

      await expect(first).resolves.toBeNull();
      await expect(second).resolves.toBe("Second answer");
      await settle();

      expect(wireKinds(clientSent)).toEqual(["sync", "set:provider", "cmd:abort", "cmd:send"]);
      expect(sentSendArgs(clientSent)[0]).toBe("Second");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(core.messages).toEqual([
        { role: "user", content: "Second" },
        { role: "assistant", content: "Second answer" },
      ]);
      expect(el.messages).toEqual(core.messages);
      expect(el.error).toBeNull();

      cleanup();
    });

    it("abort()直後にack待ちのないsendを呼んでも中断されない", async () => {
      answerFetch("After abort");

      const { el, core, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";
      el.abort();

      await expect(el.send()).resolves.toBe("After abort");
      expect(wireKinds(clientSent)).toEqual(["sync", "cmd:abort", "cmd:send"]);

      cleanup();
    });

    it("invoke済みのsendは従来どおりabortコマンドで中断され、ack待ちのsendは送られない", async () => {
      hangingFetchUntilAbort();

      const { el, core, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Running";
      const running = el.send(); // invoked right away: no provider ack pending
      await settle();
      expect(el.loading).toBe(true);

      el.setAttribute("provider", "openai");
      el.prompt = "Waiting";
      const waiting = el.send(); // waits for the provider ack
      el.abort();

      await expect(running).resolves.toBeNull();
      await expect(waiting).resolves.toBeNull();
      await settle();

      expect(wireKinds(clientSent)).toEqual(["sync", "cmd:send", "set:provider", "cmd:abort"]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(core.messages).toEqual([]);
      expect(el.loading).toBe(false);
      expect(el.error).toBeNull();

      cleanup();
    });

    it("ack待ち中にabort()し、そのackが失敗してもsendはnullに決着し、失敗はel.errorに残る", async () => {
      const { el, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      el.setAttribute("provider", "no-such-provider");
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      const result = el.send();
      el.abort();

      await expect(result).resolves.toBeNull();
      await settle();
      expect((el.error as Error).message).toContain('Unknown provider: "no-such-provider"');
      expect(clientSent.some(m => m.type === "cmd" && m.name === "send")).toBe(false);
      // The provider failure still blocks the next send().
      await expect(el.send()).rejects.toThrow('Unknown provider: "no-such-provider"');

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // Element removed while send() still waits for the `provider` ack
  // -----------------------------------------------------------------------
  // Removing the element disposes the proxy. A send() already invoked then
  // settles as a transport failure (WC_BINDABLE_DISPOSED: resolves null,
  // `error` set, loading reset). One still waiting for the `provider` ack
  // used to reject instead: the ack's DISPOSED rejection was taken for a
  // failed provider change.
  describe("providerのack待ち中の要素削除", () => {
    const outcome = (p: Promise<string | null>) =>
      p.then(value => ({ value }), (error: unknown) => ({ error }));
    const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
    const sendCmds = (sent: ClientMessage[]) =>
      sent.filter(m => m.type === "cmd" && m.name === "send");

    function answerFetch(content: string): void {
      fetchSpy.mockResolvedValue(jsonResponse({ choices: [{ message: { content } }] }));
    }

    /** Re-attach `el` to a fresh server, as connectedCallback does after a removal. */
    function attachToNewServer(el: Ai): { core: AiCore; clientSent: ClientMessage[]; cleanup: () => void } {
      const core = new AiCore();
      const { client, server, clientSent } = createMockTransportPair();
      const shell = new RemoteShellProxy(core, server);
      (el as any)._connectRemote(client);
      document.body.appendChild(el);
      return { core, clientSent, cleanup: () => { shell.dispose(); el.remove(); } };
    }

    /**
     * `errors` collects the failures reported through `ai-agent:error` (the
     * `null`s a server sync dispatches — e.g. when its send() starts — are
     * left out).
     */
    function recordEvents(el: Ai): { errors: unknown[]; loading: boolean[] } {
      const errors: unknown[] = [];
      const loading: boolean[] = [];
      el.addEventListener("ai-agent:error", (e) => {
        const detail = (e as CustomEvent).detail;
        if (detail !== null) errors.push(detail);
      });
      el.addEventListener("ai-agent:loading-changed", e => loading.push((e as CustomEvent).detail));
      return { errors, loading };
    }

    const timings = ["ack待ち・sync前", "ack待ち・sync後", "invoke後"] as const;
    for (const timing of timings) {
      it(`${timing}に要素を外すと、sendはWC_BINDABLE_DISPOSEDのtransport failureとしてnullに決着する`, async () => {
        hangingFetchUntilAbort();

        const { el, core, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        if (timing !== "ack待ち・sync前") await settle();
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        if (timing === "invoke後") await settle(); // ack received: send() invokes at once
        const events = recordEvents(el);
        const result = outcome(el.send());
        if (timing === "invoke後") {
          await settle();
          expect(el.loading).toBe(true);
        }

        el.remove();

        expect(await result).toEqual({ value: null });
        expect(codeOf(el.error)).toBe("WC_BINDABLE_DISPOSED");
        // Reported once, by the send() — the same Error el.error holds.
        expect(events.errors).toHaveLength(1);
        expect(events.errors[0]).toBe(el.error);
        expect(el.loading).toBe(false);
        expect(el.streaming).toBe(false);
        if (timing === "invoke後") {
          // The reset reaches bind() consumers too, not only the getter.
          expect(events.loading.at(-1)).toBe(false);
          await settle();
          expect(fetchSpy).toHaveBeenCalledTimes(1);
          expect(core.loading).toBe(false); // the removal's abort reached the server
        } else {
          await settle();
          expect(sendCmds(clientSent)).toEqual([]);
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(core.messages).toEqual([]);
        }

        cleanup();
      });
    }

    it("要素を移動（外して直ちに付け直す）しても、ack待ちのsendは元の接続のDISPOSEDで決着し、新しい接続には送られない", async () => {
      answerFetch("Answer");

      const { el, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      el.setAttribute("provider", "openai");
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";
      const result = outcome(el.send()); // waits for the provider ack

      el.remove();
      const moved = attachToNewServer(el); // re-applies `provider` on the new connection

      expect(await result).toEqual({ value: null });
      expect(codeOf(el.error)).toBe("WC_BINDABLE_DISPOSED");
      await settle();
      expect(sendCmds(clientSent)).toEqual([]);
      expect(wireKinds(moved.clientSent)).toEqual(["sync", "set:provider"]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // The new connection is unaffected: its sync cleared the error, and the
      // next send() runs there.
      expect(el.error).toBeNull();
      await expect(el.send()).resolves.toBe("Answer");
      expect(wireKinds(moved.clientSent)).toEqual(["sync", "set:provider", "cmd:send"]);

      moved.cleanup();
      cleanup();
    });

    it("providerを外す（removeAttribute）ackの待ち中に要素を外しても、付け直した後のsendは影響を受けない", async () => {
      answerFetch("Answer");

      const { el, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      el.setAttribute("provider", "openai");
      await settle();
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";
      el.removeAttribute("provider"); // ack for `provider = null` in flight
      const result = outcome(el.send());

      el.remove();
      expect(await result).toEqual({ value: null });
      expect(codeOf(el.error)).toBe("WC_BINDABLE_DISPOSED");

      // No `provider` attribute, so nothing is re-applied on re-attach: the
      // DISPOSED of the old connection must not be held as a provider failure.
      const again = attachToNewServer(el);
      again.core.provider = "openai"; // the server decides the provider
      await settle();
      expect(el.error).toBeNull();
      await expect(el.send()).resolves.toBe("Answer");

      again.cleanup();
      cleanup();
    });

    it("ackが本当に失敗した場合（サーバーがproviderを拒否）、ack待ちのsendは従来どおりrejectする", async () => {
      const { el, clientSent, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      el.setAttribute("provider", "no-such-provider");
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";

      await expect(el.send()).rejects.toThrow('Unknown provider: "no-such-provider"');
      expect((el.error as Error).message).toContain('Unknown provider: "no-such-provider"');
      expect(sendCmds(clientSent)).toEqual([]);

      cleanup();
    });

    // The ack outcome is classified by error.code, like an invoke's: a code
    // the server sends is never a transport failure, even one that names a
    // consumer-only code (the proxy re-codes it to WC_BINDABLE_REMOTE_THROW).
    for (const { sent, received } of [
      { sent: "WC_BINDABLE_INVALID_JSON_VALUE", received: "WC_BINDABLE_INVALID_JSON_VALUE" },
      { sent: "WC_BINDABLE_DISPOSED", received: "WC_BINDABLE_REMOTE_THROW" },
      { sent: "WC_BINDABLE_TERMINAL_FAILURE", received: "WC_BINDABLE_REMOTE_THROW" },
    ]) {
      it(`サーバーがproviderのackを${sent}で失敗させた場合、ack待ちのsendは${received}でrejectする`, async () => {
        let sentFrames: ClientMessage[] = [];
        const fixture = createRemoteAi({
          rewriteServerMessage: (msg) => {
            const isProviderAck = msg.type === "return"
              && sentFrames.some(m => m.type === "set" && m.name === "provider" && m.id === msg.id);
            return isProviderAck
              ? { type: "throw", id: msg.id, error: { name: "Error", message: "provider rejected", code: sent } }
              : msg;
          },
        });
        sentFrames = fixture.clientSent;
        const { el, cleanup } = fixture;
        document.body.appendChild(el);
        await settle();
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.prompt = "Hi";

        await expect(el.send()).rejects.toMatchObject({ code: received, message: "provider rejected" });
        expect(codeOf(el.error)).toBe(received);
        expect(sendCmds(sentFrames)).toEqual([]);

        cleanup();
      });
    }

    it("ack待ち中にtransportがcloseすると、invoke後のcloseと同じくWC_BINDABLE_TERMINAL_FAILUREでnullに決着する", async () => {
      const { el, clientSent, closeTransport, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      el.setAttribute("provider", "openai");
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      const events = recordEvents(el);
      const result = outcome(el.send());

      closeTransport();

      expect(await result).toEqual({ value: null });
      expect(codeOf(el.error)).toBe("WC_BINDABLE_TERMINAL_FAILURE");
      expect(events.errors).toEqual([el.error]); // the ack reported it; send() did not repeat it
      expect(el.loading).toBe(false);
      // Later calls find the connection closed as well.
      await expect(el.send()).resolves.toBeNull();
      expect(codeOf(el.error)).toBe("WC_BINDABLE_TERMINAL_FAILURE");
      expect(sendCmds(clientSent)).toEqual([]);

      cleanup();
    });

    for (const order of ["abort → 削除", "削除 → abort"] as const) {
      it(`ack待ち中の${order}: sendは一度だけ先に起きた方で決着し、付け直した後のsendに影響しない`, async () => {
        answerFetch("Answer");

        const { el, clientSent, cleanup } = createRemoteAi();
        document.body.appendChild(el);
        await settle();
        el.setAttribute("provider", "openai");
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        const events = recordEvents(el);
        const result = outcome(el.send());

        if (order === "abort → 削除") {
          el.abort();
          el.remove();
        } else {
          el.remove();
          el.abort();
        }

        expect(await result).toEqual({ value: null });
        if (order === "abort → 削除") {
          // Cancelled before the removal: the abort contract (error untouched).
          expect(el.error).toBeNull();
          expect(events.errors).toEqual([]);
        } else {
          // Settled by the removal; the later abort() has nothing to cancel.
          expect(codeOf(el.error)).toBe("WC_BINDABLE_DISPOSED");
          expect(events.errors).toEqual([el.error]);
        }
        await settle();
        expect(sendCmds(clientSent)).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();

        const again = attachToNewServer(el);
        await expect(el.send()).resolves.toBe("Answer");
        expect(el.error).toBeNull();
        expect(wireKinds(again.clientSent)).toEqual(["sync", "set:provider", "cmd:send"]);

        again.cleanup();
        cleanup();
      });
    }
  });

  // -----------------------------------------------------------------------
  // Transport failures are recognised by error.code (coded by the proxy)
  // -----------------------------------------------------------------------
  describe("transport errorのerror.code判定", () => {
    it("send中にtransportがcloseするとWC_BINDABLE_TERMINAL_FAILUREでnullに決着しloadingが戻る", async () => {
      hangingFetchUntilAbort();

      const { el, core, closeTransport, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";
      const result = el.send();
      await settle();
      expect(el.loading).toBe(true);

      closeTransport();

      await expect(result).resolves.toBeNull();
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_TERMINAL_FAILURE");
      expect(el.loading).toBe(false);

      cleanup();
    });

    it("declaration protocol不一致の後のsendはWC_BINDABLE_TERMINAL_FAILUREのtransport errorとしてnullに決着する", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ choices: [{ message: { content: "must not run" } }] }));

      const { el, core, clientSent, cleanup } = createRemoteAi({
        rewriteServerMessage: (msg) => (msg.type === "sync" && msg.declarationFingerprint
          ? { ...msg, declarationFingerprint: { ...msg.declarationFingerprint, protocol: "wc-bindable-2" } }
          : msg),
      });
      core.provider = "openai";
      document.body.appendChild(el);
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";

      // The call caught by the mismatch itself carries the trigger code and
      // is re-thrown (a client/server incompatibility, not a transport glitch).
      await expect(el.send()).rejects.toMatchObject({ code: "WC_BINDABLE_PROTOCOL_ERROR" });
      expect(el.error).toBeNull();

      // Later calls find the proxy in its terminal state.
      await expect(el.send()).resolves.toBeNull();
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_TERMINAL_FAILURE");
      expect((el.error as Error).message).toBe("RemoteCoreProxy: transport in terminal state");
      expect(el.loading).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(wireKinds(clientSent)).toEqual(["sync"]);

      cleanup();
    });

    it("pre-sync queueが満杯のときのsendはWC_BINDABLE_PRE_SYNC_QUEUE_FULLのtransport errorとしてnullに決着する", async () => {
      const { el, shell, clientSent, cleanup } = createRemoteAi();
      shell.dispose(); // the server never answers the sync
      document.body.appendChild(el);
      // 1 024 (the library's maxPreSyncQueue default) queued abort commands.
      for (let i = 0; i < 1024; i++) el.abort();
      el.setAttribute("model", "gpt-4o");
      el.prompt = "Hi";

      await expect(el.send()).resolves.toBeNull();
      expect((el.error as { code?: string } | null)?.code).toBe("WC_BINDABLE_PRE_SYNC_QUEUE_FULL");
      expect(el.loading).toBe(false);
      expect(wireKinds(clientSent)).toEqual(["sync"]);

      cleanup();
    });
  });

  // -----------------------------------------------------------------------
  // AiCore.originalError — the original exception stays on the server
  // -----------------------------------------------------------------------
  describe("AiCore.originalError — 元の例外はサーバーに留まる", () => {
    const DECLARED = AiCore.wcBindable.properties.map(p => p.name);

    /**
     * Shaped like the error Node's fetch (undici) throws: a `TypeError` with a
     * `cause` carrying an internal address, plus an extra field. Only the
     * instance has the cause / the field, so finding them on the wire would
     * mean the instance (not the snapshot) was sent.
     */
    function networkFailure(): TypeError & { cause: Error; requestId: string } {
      return Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:443"), { code: "ECONNREFUSED" }),
        requestId: "REQ-7f3a",
      });
    }

    /** A thrown `Response` whose header only the instance (the `cause`) keeps. */
    function upstreamResponse(): Response {
      return new Response("upstream down", {
        status: 503,
        statusText: "Service Unavailable",
        headers: { "x-request-id": "REQ-7f3a" },
      });
    }

    /** Record every server → client frame, as decoded off the wire. */
    function recordServerFrames(): {
      frames: ServerMessage[];
      rewriteServerMessage: (msg: ServerMessage) => ServerMessage;
    } {
      const frames: ServerMessage[] = [];
      return { frames, rewriteServerMessage: (msg) => { frames.push(msg); return msg; } };
    }

    /**
     * Data only the instance carries never crosses, and property frames
     * carry declared names only. (`error` itself — the JSON-safe
     * `{ name, message }` snapshot — is the declared wire value and is
     * checked by each test separately.)
     */
    function expectNoInstanceOnlyData(frames: ServerMessage[]): void {
      const text = JSON.stringify(frames);
      for (const leaked of ["ECONNREFUSED", "10.0.0.7", "REQ-7f3a", "AiHttpError", "\"cause\""]) {
        expect(text).not.toContain(leaked);
      }
      for (const m of frames) {
        if (m.type === "sync") {
          for (const name of Object.keys(m.values)) expect(DECLARED).toContain(name);
          expect(m.getterFailures).toBeUndefined();
        } else if (m.type === "update") {
          expect(DECLARED).toContain(m.name);
        }
      }
    }

    function errorUpdates(frames: ServerMessage[]): unknown[] {
      return frames
        .filter((m): m is Extract<ServerMessage, { type: "update" }> =>
          m.type === "update" && m.name === "error" && m.value != null)
        .map(m => m.value);
    }

    it("サーバーのコードはCoreのai-agent:errorで元の例外（name / message / stack / cause）を読め、sync / update / throwのどれにも載らない", async () => {
      const original = networkFailure();
      fetchSpy.mockRejectedValueOnce(original);

      const { frames, rewriteServerMessage } = recordServerFrames();
      const { el, core, shellWarnings, cleanup } = createRemoteAi({ rewriteServerMessage });
      // The README recipe: listen on the Core's own event, read the instance.
      const logged: Array<Error | null> = [];
      core.addEventListener("ai-agent:error", () => { logged.push(core.originalError); });
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";

      await expect(el.send()).resolves.toBeNull();
      await settle();

      // Server side: the exception itself. `null` first — the send's start
      // clears the slot before the request, and the listener sees that too.
      expect(logged).toHaveLength(2);
      expect(logged[0]).toBeNull();
      expect(logged[1]).toBe(original);
      const seen = core.originalError as ReturnType<typeof networkFailure>;
      expect(seen).toBe(original);
      expect(seen.name).toBe("TypeError");
      expect(seen.message).toBe("fetch failed");
      expect(typeof seen.stack).toBe("string");
      expect(seen.stack).toBe(original.stack);
      expect(seen.cause.message).toBe("connect ECONNREFUSED 10.0.0.7:443");
      expect(seen.requestId).toBe("REQ-7f3a");

      // Browser side: the Error revived from the snapshot, as before.
      expect(el.error).toBeInstanceOf(Error);
      expect(el.error).toMatchObject({ name: "TypeError", message: "fetch failed" });
      expect((el.error as Error & { cause?: unknown }).cause).toBeUndefined();
      expect((el.error as unknown as { requestId?: unknown }).requestId).toBeUndefined();

      // The failed send settles with `return null`; its failure travels only
      // as the `error` update — the { name, message } snapshot, no stack.
      expect(errorUpdates(frames)).toEqual([{ name: "TypeError", message: "fetch failed" }]);

      // A validation rejection afterwards is a `throw` frame. It leaves
      // `error` / `originalError` untouched and carries nothing of the instance.
      core.provider = null;
      await expect(el.send()).rejects.toThrow("provider is required");
      await settle();
      expect(core.originalError).toBe(original);
      const throws = frames.filter(m => m.type === "throw");
      expect(throws).toHaveLength(1);
      expect(JSON.stringify(throws)).not.toContain("fetch failed");

      expect(frames.some(m => m.type === "sync")).toBe(true);
      expect(JSON.stringify(frames)).not.toContain("originalError");
      expectNoInstanceOnlyData(frames);
      expect(shellWarnings).toEqual([]);

      cleanup();
    });

    it("HTTPエラー（throwされたResponse）はname \"AiHttpError\"・causeにそのResponseで残り、wireには従来の射影だけが載る", async () => {
      const thrown = upstreamResponse();
      fetchSpy.mockRejectedValueOnce(thrown);

      const { frames, rewriteServerMessage } = recordServerFrames();
      const { el, core, shellWarnings, cleanup } = createRemoteAi({ rewriteServerMessage });
      const logged: Array<Error | null> = [];
      core.addEventListener("ai-agent:error", () => { logged.push(core.originalError); });
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";
      await expect(el.send()).resolves.toBeNull();
      await settle();

      expect(logged).toHaveLength(2);
      expect(logged[1]).toBe(core.originalError);
      expect(core.originalError).toBeInstanceOf(Error);
      expect(core.originalError).toMatchObject({ name: "AiHttpError", message: "HTTP 503 Service Unavailable" });
      expect((core.originalError as Error & { cause?: unknown }).cause).toBe(thrown);

      const projected = { status: 503, statusText: "Service Unavailable", body: "" };
      expect(el.error).toStrictEqual(projected);
      expect(errorUpdates(frames)).toEqual([projected]);
      expect(JSON.stringify(frames)).not.toContain("originalError");
      expectNoInstanceOnlyData(frames);
      expect(shellWarnings).toEqual([]);

      cleanup();
    });

    const lateJoinCases: Array<{
      label: string;
      thrown: () => unknown;
      wireError: (thrown: any) => unknown;
      expectOriginal: (original: Error | null, thrown: any) => void;
    }> = [
      {
        label: "Error",
        thrown: networkFailure,
        wireError: () => ({ name: "TypeError", message: "fetch failed" }),
        expectOriginal: (original, thrown) => expect(original).toBe(thrown),
      },
      {
        label: "HTTPエラー",
        thrown: upstreamResponse,
        wireError: () => ({ status: 503, statusText: "Service Unavailable", body: "" }),
        expectOriginal: (original, thrown) => {
          expect(original).toMatchObject({ name: "AiHttpError" });
          expect((original as Error & { cause?: unknown }).cause).toBe(thrown);
        },
      },
    ];

    for (const { label, thrown: makeThrown, wireError, expectOriginal } of lateJoinCases) {
      it(`失敗の後に接続した2本目のクライアントのsyncにも載らない（${label}）`, async () => {
        const thrown = makeThrown();
        fetchSpy.mockRejectedValueOnce(thrown);

        const first = createRemoteAi();
        document.body.appendChild(first.el);
        await settle();
        first.core.provider = "openai";
        first.el.setAttribute("model", "gpt-4o");
        first.el.stream = false;
        first.el.prompt = "Hi";
        await expect(first.el.send()).resolves.toBeNull();
        await settle();
        expectOriginal(first.core.originalError, thrown);

        // A second connection to the same Core: its first frame is the sync,
        // which reads `core.error` directly.
        const { frames, rewriteServerMessage } = recordServerFrames();
        const wire2 = createMockTransportPair({ rewriteServerMessage });
        const shellWarnings2: string[] = [];
        const shell2 = new RemoteShellProxy(first.core, wire2.server, {
          logger: {
            warn: (msg: string) => { shellWarnings2.push(msg); },
            error: (msg: string) => { shellWarnings2.push(msg); },
          },
        });
        const el2 = document.createElement("ai-agent") as Ai;
        (el2 as any)._connectRemote(wire2.client);
        document.body.appendChild(el2);
        await settle();

        const sync = frames.find((m): m is Extract<ServerMessage, { type: "sync" }> => m.type === "sync");
        expect(sync).toBeDefined();
        expect(sync!.values.error).toEqual(wireError(thrown));
        expect(JSON.stringify(sync)).not.toContain("originalError");
        expectNoInstanceOnlyData(frames);
        expect(shellWarnings2).toEqual([]);
        expect(el2.error).toMatchObject(wireError(thrown) as object);
        // Still the same instance on the server.
        expectOriginal(first.core.originalError, thrown);

        shell2.dispose();
        el2.remove();
        first.cleanup();
      });
    }

    it("クライアントからは取得も設定もできない: 手書きのcmd / setはWC_BINDABLE_UNDECLARED_*で拒否される", async () => {
      const original = networkFailure();
      fetchSpy.mockRejectedValueOnce(original);
      const core = new AiCore();
      core.provider = "openai";
      await expect(core.send("Hi", { model: "gpt-4o", stream: false })).resolves.toBeNull();
      expect(core.originalError).toBe(original);

      // Hand-written frames, as a hostile client would send them.
      const { client, server } = createMockTransportPair();
      const shell = new RemoteShellProxy(core, server);
      const frames: ServerMessage[] = [];
      client.onMessage((msg) => { frames.push(msg); });
      client.send({ type: "sync" });
      client.send({ type: "cmd", name: "originalError", id: "probe", args: [] });
      client.send({ type: "set", name: "originalError", value: null, id: "probe-set" });
      await settle();

      const answer = frames.find((m): m is Extract<ServerMessage, { type: "throw" }> =>
        m.type === "throw" && m.id === "probe");
      expect(answer?.error).toMatchObject({ code: "WC_BINDABLE_UNDECLARED_COMMAND" });
      const setAnswer = frames.find((m): m is Extract<ServerMessage, { type: "throw" }> =>
        m.type === "throw" && m.id === "probe-set");
      expect(setAnswer?.error).toMatchObject({ code: "WC_BINDABLE_UNDECLARED_INPUT" });
      // The rejections name the probe, but carry nothing of the instance.
      expectNoInstanceOnlyData(frames);
      expect(core.originalError).toBe(original);

      shell.dispose();
    });

    it("回復（次のsendの成功）でerrorと一緒にnullに戻り、そのai-agent:errorのリスナーもnullを読む", async () => {
      fetchSpy.mockRejectedValueOnce(networkFailure());
      fetchSpy.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "recovered" } }] }));

      const { frames, rewriteServerMessage } = recordServerFrames();
      const { el, core, cleanup } = createRemoteAi({ rewriteServerMessage });
      const logged: Array<{ error: unknown; originalError: Error | null }> = [];
      core.addEventListener("ai-agent:error", () => {
        logged.push({ error: core.error, originalError: core.originalError });
      });
      document.body.appendChild(el);
      await settle();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "Hi";
      await expect(el.send()).resolves.toBeNull();
      await settle();
      expect(core.originalError).toBeInstanceOf(TypeError);
      expect(el.error).toBeInstanceOf(Error);

      await expect(el.send()).resolves.toBe("recovered");
      await settle();

      expect(core.error).toBeNull();
      expect(core.originalError).toBeNull();
      expect(el.error).toBeNull();
      // [first send's clear, the failure, second send's clear] — error and
      // originalError always change together.
      expect(logged.map(e => e.originalError === null)).toEqual([true, false, true]);
      for (const e of logged) expect(e.error === null).toBe(e.originalError === null);
      expectNoInstanceOnlyData(frames);

      cleanup();
    });

    // The server's stack trace is withheld from the browser
    // (SPEC-extensions.md § Error envelope, "Security note on `stack`").
    describe("サーバー側のstackはブラウザへ送らない", () => {
      const STACK_MARKER = "serverOnlyFrame_c0ffee";

      /** An Error whose stack only the server may see; the marker finds it on the wire. */
      function errorWithServerStack(): TypeError {
        const error = new TypeError("fetch failed");
        error.stack = `TypeError: fetch failed\n    at ${STACK_MARKER} (/srv/app/node_modules/undici/lib/fetch.js:1:1)`;
        return error;
      }

      it("sync / update / throwのどのフレームにも載らず、core.originalErrorには残る", async () => {
        const original = errorWithServerStack();
        fetchSpy.mockRejectedValueOnce(original);

        const { frames, rewriteServerMessage } = recordServerFrames();
        const { el, core, shellWarnings, cleanup } = createRemoteAi({ rewriteServerMessage });
        document.body.appendChild(el);
        await settle();

        // update: the failure is recorded while this client is connected.
        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        await expect(el.send()).resolves.toBeNull();
        await settle();

        // sync: a second client connects to the Core that holds the failure.
        const late = recordServerFrames();
        const wire2 = createMockTransportPair({ rewriteServerMessage: late.rewriteServerMessage });
        const shell2 = new RemoteShellProxy(core, wire2.server);
        const el2 = document.createElement("ai-agent") as Ai;
        (el2 as any)._connectRemote(wire2.client);
        document.body.appendChild(el2);
        await settle();

        // throw: a validation rejection on the first connection afterwards.
        core.provider = null;
        await expect(el.send()).rejects.toThrow("provider is required");
        await settle();

        const all = [...frames, ...late.frames];
        // Every kind of frame the server sent is covered.
        expect(all.some(m => m.type === "sync")).toBe(true);
        expect(errorUpdates(all)).toHaveLength(1);
        expect(all.some(m => m.type === "return")).toBe(true);
        expect(all.some(m => m.type === "throw")).toBe(true);
        // The server's stack is in none of them.
        expect(JSON.stringify(all)).not.toContain(STACK_MARKER);
        expect(errorUpdates(all)).toEqual([{ name: "TypeError", message: "fetch failed" }]);
        const sync2 = late.frames.find((m): m is Extract<ServerMessage, { type: "sync" }> => m.type === "sync");
        expect(sync2!.values.error).toStrictEqual({ name: "TypeError", message: "fetch failed" });

        // It stays on the server.
        expect(core.originalError).toBe(original);
        expect(core.originalError!.stack).toContain(STACK_MARKER);

        // The browser-side Errors keep name / message, not the server's stack.
        for (const element of [el, el2]) {
          expect(element.error).toBeInstanceOf(Error);
          expect(element.error).toMatchObject({ name: "TypeError", message: "fetch failed" });
          expect(String((element.error as Error).stack)).not.toContain(STACK_MARKER);
        }
        expect(shellWarnings).toEqual([]);

        shell2.dispose();
        el2.remove();
        cleanup();
      });
    });

    // A thrown value that is neither an Error nor HTTP-shaped.
    describe("Errorでない値のthrow", () => {
      it.each([
        ["{ code, message }", { code: "E_UPSTREAM", message: "upstream refused" }, { name: "Error", message: "upstream refused" }],
        ["{ name, message }", { name: "AccessDenied", message: "denied" }, { name: "AccessDenied", message: "denied" }],
      ])("messageを持つplain object %s はel.errorに元のname / messageで届く", async (_label, thrown, expected) => {
        fetchSpy.mockRejectedValueOnce(thrown);

        const { frames, rewriteServerMessage } = recordServerFrames();
        const { el, core, shellWarnings, cleanup } = createRemoteAi({ rewriteServerMessage });
        document.body.appendChild(el);
        await settle();

        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        await expect(el.send()).resolves.toBeNull();
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject(expected);
        expect(el.loading).toBe(false);
        expect(errorUpdates(frames)).toEqual([expected]);
        // The server keeps the Error built in its place: same name / message,
        // no cause (as s3-uploader's toError).
        expect(core.originalError).toBeInstanceOf(Error);
        expect(core.originalError).toMatchObject(expected);
        expect((core.originalError as Error & { cause?: unknown }).cause).toBeUndefined();
        expect(JSON.stringify(frames)).not.toContain("[object Object]");
        expect(shellWarnings).toEqual([]);

        cleanup();
      });

      it("messageを持つplain objectはsync経路（後から接続したクライアント）でも元のmessageで届く", async () => {
        fetchSpy.mockRejectedValueOnce({ code: "E_UPSTREAM", message: "upstream refused" });

        const { el, core, shellWarnings, connect, cleanup } = createRemoteAi({ deferConnect: true });
        core.provider = "openai";
        await expect(core.send("Hi", { model: "gpt-4o", stream: false })).resolves.toBeNull();

        connect();
        document.body.appendChild(el);
        await settle();

        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject({ name: "Error", message: "upstream refused" });
        expect(shellWarnings).toEqual([]);

        cleanup();
      });

      const revokedProxy = (): object => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      };
      it.each([
        ["Object.create(null)", () => Object.create(null)],
        ["toStringが例外を投げるobject", () => ({ toString() { throw new Error("no string form"); } })],
        ["revokeされたProxy", revokedProxy],
      ])("String()できない値（%s）でもsendはnullに決着し、loadingは止まる", async (_label, makeThrown) => {
        fetchSpy.mockRejectedValueOnce(makeThrown());

        const { frames, rewriteServerMessage } = recordServerFrames();
        const { el, core, shellWarnings, cleanup } = createRemoteAi({ rewriteServerMessage });
        document.body.appendChild(el);
        await settle();
        const loading: boolean[] = [];
        el.addEventListener("ai-agent:loading-changed", (e) => loading.push((e as CustomEvent).detail));

        core.provider = "openai";
        el.setAttribute("model", "gpt-4o");
        el.stream = false;
        el.prompt = "Hi";
        await expect(el.send()).resolves.toBeNull();
        await settle();

        expect(core.loading).toBe(false);
        expect(el.loading).toBe(false);
        expect(el.streaming).toBe(false);
        expect(loading.at(-1)).toBe(false);
        expect(el.error).toBeInstanceOf(Error);
        expect(el.error).toMatchObject({ name: "Error", message: "<unstringifiable thrown value>" });
        expect(el.messages).toEqual([]);
        // Recorded on `error`, not thrown back as a command failure.
        expect(frames.some(m => m.type === "throw")).toBe(false);
        expect(errorUpdates(frames)).toEqual([{ name: "Error", message: "<unstringifiable thrown value>" }]);
        expect(shellWarnings).toEqual([]);

        cleanup();
      });
    });
  });
  // -----------------------------------------------------------------------
  // finishReason (declared output, like usage)
  // -----------------------------------------------------------------------
  describe("finishReason", () => {
    const cutOff = () => jsonResponse({
      choices: [{ message: { content: "Here is the fo" }, finish_reason: "length" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });

    it("サーバーの値がクライアントに届く: 切れた応答は length、エラーなし", async () => {
      fetchSpy.mockResolvedValueOnce(cutOff());
      const { el, core, clientSent, shellWarnings, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      expect(el.finishReason).toBeNull();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "A sign-up form, please.";

      const events: Array<[string, unknown]> = [];
      for (const prop of Ai.wcBindable.properties) {
        el.addEventListener(prop.event, (e: Event) => events.push([prop.name, (e as CustomEvent).detail]));
      }

      const result = await el.send();
      await settle();

      expect(result).toBe("Here is the fo");
      expect(el.error).toBeNull();
      expect(core.finishReason).toBe("length");
      expect(el.finishReason).toBe("length");
      expect(el.messages.at(-1)!.finishReason).toBe("length");

      // 要素のイベント: 開始時の null、確定値の順。確定値は loading:false より前に届く。
      const finish = events.filter(([name]) => name === "finishReason").map(([, detail]) => detail);
      expect(finish).toEqual([null, "length"]);
      const names = events.map(([name, detail]) => (name === "loading" || name === "finishReason" ? `${name}:${detail}` : name));
      expect(names.indexOf("finishReason:length")).toBeLessThan(names.lastIndexOf("loading:false"));

      // クライアントは finishReason を設定も呼び出しもしない（出力だけ）。
      expect(wireKinds(clientSent).some(k => k.includes("finishReason"))).toBe(false);
      expect(shellWarnings).toEqual([]);

      cleanup();
    });

    it("次の send() の開始で null に戻り、中断された send() では null のまま", async () => {
      fetchSpy.mockResolvedValueOnce(cutOff());
      const { el, core, cleanup } = createRemoteAi();
      document.body.appendChild(el);
      await settle();
      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "one";
      await el.send();
      await settle();
      expect(el.finishReason).toBe("length");

      hangingFetchUntilAbort();
      el.prompt = "two";
      const pending = el.send();
      await settle();
      expect(el.loading).toBe(true);
      expect(el.finishReason).toBeNull();

      el.abort();
      await expect(pending).resolves.toBeNull();
      await settle();

      expect(el.loading).toBe(false);
      expect(el.finishReason).toBeNull();
      expect(core.finishReason).toBeNull();
      expect(el.error).toBeNull();

      cleanup();
    });

    it("後から接続した要素は、最初の sync で値を受け取る", async () => {
      fetchSpy.mockResolvedValueOnce(cutOff());
      const { el, core, connect, cleanup } = createRemoteAi({ deferConnect: true });
      core.provider = "openai";
      await core.send("A sign-up form, please.", { model: "gpt-4o", stream: false });
      expect(core.finishReason).toBe("length");

      connect();
      document.body.appendChild(el);
      await settle();

      expect(el.finishReason).toBe("length");

      cleanup();
    });

    it("finishReason を送らないサーバー（古い版）では null のまま動く", async () => {
      fetchSpy.mockResolvedValueOnce(cutOff());
      // An older server does not declare the property: its sync has no such
      // value and it never sends the update.
      const rewriteServerMessage = (msg: ServerMessage): ServerMessage | null => {
        if (msg.type === "sync") {
          const { finishReason: _dropped, ...values } = msg.values as Record<string, unknown>;
          return { ...msg, values } as ServerMessage;
        }
        if (msg.type === "update" && msg.name === "finishReason") return null;
        return msg;
      };
      const { el, core, cleanup } = createRemoteAi({ rewriteServerMessage });
      document.body.appendChild(el);
      await settle();
      expect(el.finishReason).toBeNull();

      core.provider = "openai";
      el.setAttribute("model", "gpt-4o");
      el.stream = false;
      el.prompt = "A sign-up form, please.";
      const result = await el.send();
      await settle();

      expect(result).toBe("Here is the fo");
      expect(el.finishReason).toBeNull();
      expect(el.error).toBeNull();
      // The reason is still on the history entry.
      expect(el.messages.at(-1)!.finishReason).toBe("length");

      cleanup();
    });
  });
});
