import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { describeNonJsonValue } from "@wc-bindable/remote";
import { AiCore } from "../src/core/AiCore";
import { AnthropicProvider } from "../src/providers/AnthropicProvider";

// プロンプトキャッシュの読み書き（Anthropic の cache_read_input_tokens /
// cache_creation_input_tokens）を usage に載せる。promptTokens / totalTokens の
// 意味は変えない（Anthropic の input_tokens はキャッシュ分を含まない値）。

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: null,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    body: stream,
    json: () => Promise.reject(new Error("streaming")),
    text: () => Promise.reject(new Error("streaming")),
  } as unknown as Response;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("AnthropicProvider: プロンプトキャッシュの usage", () => {
  const provider = new AnthropicProvider();

  describe("parseResponse", () => {
    it("キャッシュの読み書きを cacheReadTokens / cacheCreationTokens に入れる", () => {
      const result = provider.parseResponse({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 54, cache_creation_input_tokens: 120, cache_read_input_tokens: 8675, output_tokens: 256 },
      });
      expect(result.usage).toEqual({
        promptTokens: 54,
        completionTokens: 256,
        totalTokens: 310,
        cacheReadTokens: 8675,
        cacheCreationTokens: 120,
      });
    });

    it("promptTokens / totalTokens はキャッシュ分を含まない（input_tokens のまま）", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 256 },
      });
      expect(result.usage!.promptTokens).toBe(54);
      expect(result.usage!.totalTokens).toBe(310);
    });

    it("報告された 0 は残す（キャッシュを見たが読み書きがなかった）", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 },
      });
      expect(result.usage).toEqual({
        promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 0, cacheCreationTokens: 0,
      });
    });

    it("API が報告しない項目はキーごと省く（undefined も入れない）", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
      expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
    });

    it("片方だけ報告された場合は、その片方だけを入れる", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, cache_read_input_tokens: 7, output_tokens: 5 },
      });
      expect(Object.keys(result.usage!).sort()).toEqual(["cacheReadTokens", "completionTokens", "promptTokens", "totalTokens"]);
      expect(result.usage!.cacheReadTokens).toBe(7);
    });

    it.each([
      ["null", null],
      ["文字列", "12"],
      ["負の数", -1],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["オブジェクト", { ephemeral_5m_input_tokens: 3 }],
    ])("数として読めない値（%s）は省く", (_label, value) => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, cache_creation_input_tokens: value, cache_read_input_tokens: value, output_tokens: 5 },
      });
      expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
    });
  });

  describe("parseStreamChunk", () => {
    it("message_start のキャッシュ分を入れる", () => {
      const result = provider.parseStreamChunk("message_start", JSON.stringify({
        type: "message_start",
        message: { usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 1 } },
      }));
      expect(result?.usage).toEqual({
        promptTokens: 54, completionTokens: 1, totalTokens: 55, cacheReadTokens: 8675, cacheCreationTokens: 0,
      });
    });

    it("message_delta がキャッシュ分を繰り返したら、その値を渡す", () => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 256 },
      }));
      expect(result?.usage).toEqual({ completionTokens: 256, cacheReadTokens: 8675, cacheCreationTokens: 0 });
      // promptTokens は message_delta からは取らない（従来どおり）。
      expect("promptTokens" in result!.usage!).toBe(false);
    });

    it("message_delta にキャッシュ分がなければキーを作らない", () => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 15 },
      }));
      expect(Object.keys(result!.usage!)).toEqual(["completionTokens"]);
    });
  });
});

describe("AiCore: プロンプトキャッシュの usage", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  const anthropicAnswer = (usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage,
    ...extra,
  });

  it("非ストリーミング: usage にキャッシュ分が入り、イベントの detail も同じ値になる", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(anthropicAnswer({
      input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 256,
    })));
    const core = new AiCore();
    core.provider = "anthropic";
    const details: unknown[] = [];
    core.addEventListener("ai-agent:usage-changed", e => details.push((e as CustomEvent).detail));

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256, stream: false });

    const expected = { promptTokens: 54, completionTokens: 256, totalTokens: 310, cacheReadTokens: 8675, cacheCreationTokens: 0 };
    expect(core.usage).toEqual(expected);
    expect(details.at(-1)).toEqual(expected);
    // remote の wire に載る値: undefined を含まない JsonValue であること。
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("ストリーミング: message_start のキャッシュ分が、message_delta の後も残る", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 54, cache_creation_input_tokens: 12, cache_read_input_tokens: 8675, output_tokens: 1 } } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 256 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256 });

    expect(core.usage).toEqual({ promptTokens: 54, completionTokens: 256, totalTokens: 310, cacheReadTokens: 8675, cacheCreationTokens: 12 });
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("ストリーミング: message_delta が繰り返したキャッシュ分は、後の値で置き換わる", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 1 } } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 150 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256 });

    expect(core.usage).toEqual({ promptTokens: 54, completionTokens: 9, totalTokens: 63, cacheReadTokens: 150, cacheCreationTokens: 0 });
  });

  it("tool の往復: ターンごとのキャッシュ分を合計する", async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({
        id: "msg_1", type: "message", role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "lookup", input: { q: "x" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, cache_creation_input_tokens: 900, cache_read_input_tokens: 0, output_tokens: 20 },
      }))
      .mockResolvedValueOnce(jsonResponse(anthropicAnswer({
        input_tokens: 30, cache_creation_input_tokens: 40, cache_read_input_tokens: 900, output_tokens: 5,
      })));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", {
      model: "claude-opus-5-5", maxTokens: 256, stream: false,
      tools: [{ name: "lookup", description: "look something up", parameters: { type: "object", properties: {} }, handler: () => "found" }],
    });

    expect(core.usage).toEqual({
      promptTokens: 40, completionTokens: 25, totalTokens: 65, cacheReadTokens: 900, cacheCreationTokens: 940,
    });
  });

  it("tool の往復: 片方のターンだけが報告した場合も、報告された分を持ち越す", async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({
        id: "msg_1", type: "message", role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "lookup", input: {} }],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 20 },
      }))
      .mockResolvedValueOnce(jsonResponse(anthropicAnswer({
        input_tokens: 30, cache_read_input_tokens: 900, output_tokens: 5,
      })));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", {
      model: "claude-opus-5-5", maxTokens: 256, stream: false,
      tools: [{ name: "lookup", description: "look something up", parameters: { type: "object", properties: {} }, handler: () => "found" }],
    });

    expect(core.usage).toEqual({ promptTokens: 40, completionTokens: 25, totalTokens: 65, cacheReadTokens: 900 });
    expect(Object.keys(core.usage!).sort()).toEqual(["cacheReadTokens", "completionTokens", "promptTokens", "totalTokens"]);
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("報告しない provider（OpenAI）では、キーを作らない", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 8 } },
    }));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hello", { model: "gpt-4o", stream: false });

    expect(Object.keys(core.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
  });
});
