import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { describeNonJsonValue } from "@wc-bindable/remote";
import { AiCore } from "../src/core/AiCore";
import { AnthropicProvider } from "../src/providers/AnthropicProvider";
import { OpenAiProvider } from "../src/providers/OpenAiProvider";
import { AzureOpenAiProvider } from "../src/providers/AzureOpenAiProvider";
import { GoogleProvider } from "../src/providers/GoogleProvider";

// usage とプロンプトキャッシュ。
// - promptTokens は、どの provider でも「その呼び出しの入力全体」。キャッシュを
//   通った分も含む。
// - cacheReadTokens / cacheCreationTokens は promptTokens の内訳で、足し合わせる
//   ものではない。provider が報告したときだけキーを持つ。
// Anthropic の input_tokens はキャッシュ分を含まない残りなので、provider が 3 つを
// 足す。OpenAI の prompt_tokens と Gemini の promptTokenCount は、もとから全体。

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

describe("AnthropicProvider: usage とプロンプトキャッシュ", () => {
  const provider = new AnthropicProvider();

  describe("parseResponse", () => {
    it("promptTokens は入力全体（input_tokens + キャッシュの読み + キャッシュの書き）", () => {
      const result = provider.parseResponse({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 54, cache_creation_input_tokens: 120, cache_read_input_tokens: 8675, output_tokens: 256 },
      });
      expect(result.usage).toEqual({
        promptTokens: 8849,
        completionTokens: 256,
        totalTokens: 9105,
        cacheReadTokens: 8675,
        cacheCreationTokens: 120,
      });
    });

    it("実 API の応答の形（2026-12-06、キャッシュを読んだ要求）でも、同じ規則で数える", () => {
      const result = provider.parseResponse({
        content: [{ type: "text", text: "ok" }],
        usage: {
          input_tokens: 42, cache_creation_input_tokens: 0, cache_read_input_tokens: 7436,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
          output_tokens: 24, output_tokens_details: { thinking_tokens: 0 },
          service_tier: "standard", inference_geo: "global", speed: "standard",
        },
      });
      expect(result.usage).toEqual({
        promptTokens: 7478, completionTokens: 24, totalTokens: 7502, cacheReadTokens: 7436, cacheCreationTokens: 0,
      });
    });

    it("キャッシュ分は promptTokens の内訳（残りが、キャッシュを通らなかった入力）", () => {
      const { usage } = provider.parseResponse({
        content: [],
        usage: { input_tokens: 54, cache_creation_input_tokens: 120, cache_read_input_tokens: 8675, output_tokens: 256 },
      });
      expect(usage!.promptTokens - usage!.cacheReadTokens! - usage!.cacheCreationTokens!).toBe(54);
      expect(usage!.totalTokens).toBe(usage!.promptTokens + usage!.completionTokens);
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

    it("API が報告しない項目はキーごと省く（undefined も入れない）。promptTokens は input_tokens", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
      expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
      expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
    });

    it("片方だけ報告された場合は、その片方だけを入れて、その分を promptTokens に足す", () => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, cache_read_input_tokens: 7, output_tokens: 5 },
      });
      expect(result.usage).toEqual({ promptTokens: 17, completionTokens: 5, totalTokens: 22, cacheReadTokens: 7 });
      expect(Object.keys(result.usage!).sort()).toEqual(["cacheReadTokens", "completionTokens", "promptTokens", "totalTokens"]);
    });

    it.each([
      ["null", null],
      ["文字列", "12"],
      ["負の数", -1],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["オブジェクト", { ephemeral_5m_input_tokens: 3 }],
    ])("数として読めない値（%s）は省き、promptTokens にも足さない", (_label, value) => {
      const result = provider.parseResponse({
        content: [],
        usage: { input_tokens: 10, cache_creation_input_tokens: value, cache_read_input_tokens: value, output_tokens: 5 },
      });
      expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
      expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
    });
  });

  describe("parseStreamChunk", () => {
    it("message_start: promptTokens は入力全体", () => {
      const result = provider.parseStreamChunk("message_start", JSON.stringify({
        type: "message_start",
        message: { usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 1 } },
      }));
      expect(result?.usage).toEqual({
        promptTokens: 8729, completionTokens: 1, totalTokens: 8730, cacheReadTokens: 8675, cacheCreationTokens: 0,
      });
    });

    it("message_delta が input_tokens を繰り返したら、入力側の 3 つをそのイベントの値で渡す", () => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 256 },
      }));
      expect(result?.usage).toEqual({ completionTokens: 256, promptTokens: 8729, cacheReadTokens: 8675, cacheCreationTokens: 0 });
    });

    it("message_delta に input_tokens がなければ、入力側には触れない（キャッシュ分だけでは合計を作れない）", () => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 150 },
      }));
      expect(result?.usage).toEqual({ completionTokens: 9 });
      expect(Object.keys(result!.usage!)).toEqual(["completionTokens"]);
    });

    it.each([
      ["null", null],
      ["文字列", "54"],
      ["負の数", -1],
    ])("message_delta の input_tokens が数として読めない（%s）ときも、入力側には触れない", (_label, value) => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        usage: { input_tokens: value, output_tokens: 9, cache_read_input_tokens: 150 },
      }));
      expect(Object.keys(result!.usage!)).toEqual(["completionTokens"]);
    });

    it("message_delta が output_tokens だけなら completionTokens だけ", () => {
      const result = provider.parseStreamChunk("message_delta", JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 15 },
      }));
      expect(Object.keys(result!.usage!)).toEqual(["completionTokens"]);
    });
  });
});

describe("OpenAiProvider / AzureOpenAiProvider: キャッシュから読んだ分", () => {
  it.each([
    ["openai", new OpenAiProvider()],
    ["azure-openai", new AzureOpenAiProvider()],
  ])("%s: prompt_tokens_details.cached_tokens を cacheReadTokens に入れる。promptTokens は prompt_tokens のまま（もとから全体）", (_name, provider) => {
    const result = provider.parseResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2006, completion_tokens: 300, total_tokens: 2306, prompt_tokens_details: { cached_tokens: 1920, audio_tokens: 0 } },
    });
    expect(result.usage).toEqual({ promptTokens: 2006, completionTokens: 300, totalTokens: 2306, cacheReadTokens: 1920 });
  });

  it("報告された 0 は残す", () => {
    const result = new OpenAiProvider().parseResponse({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } },
    });
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 0 });
  });

  it.each([
    ["prompt_tokens_details がない", {}],
    ["prompt_tokens_details が null", { prompt_tokens_details: null }],
    ["cached_tokens がない", { prompt_tokens_details: {} }],
    ["cached_tokens が null", { prompt_tokens_details: { cached_tokens: null } }],
    ["cached_tokens が文字列", { prompt_tokens_details: { cached_tokens: "8" } }],
    ["cached_tokens が負の数", { prompt_tokens_details: { cached_tokens: -1 } }],
  ])("報告されない・読めないとき（%s）はキーを作らない", (_label, extra) => {
    const result = new OpenAiProvider().parseResponse({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, ...extra },
    });
    expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
  });

  it("書いた分（cacheCreationTokens）は、この API にはないので作らない", () => {
    const result = new OpenAiProvider().parseResponse({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 8 } },
    });
    expect("cacheCreationTokens" in result.usage!).toBe(false);
  });

  it("ストリーミングの最後の usage チャンクからも入れる", () => {
    const result = new OpenAiProvider().parseStreamChunk(undefined, JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 2006, completion_tokens: 300, total_tokens: 2306, prompt_tokens_details: { cached_tokens: 1920 } },
    }));
    expect(result?.usage).toEqual({ promptTokens: 2006, completionTokens: 300, totalTokens: 2306, cacheReadTokens: 1920 });
  });
});

describe("GoogleProvider: キャッシュから読んだ分", () => {
  const provider = new GoogleProvider();

  it("cachedContentTokenCount を cacheReadTokens に入れる。promptTokens は promptTokenCount のまま（もとから全体）", () => {
    const result = provider.parseResponse({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, totalTokenCount: 5040, cachedContentTokenCount: 4800 },
    });
    expect(result.usage).toEqual({ promptTokens: 5000, completionTokens: 40, totalTokens: 5040, cacheReadTokens: 4800 });
  });

  it("報告された 0 は残す", () => {
    const result = provider.parseResponse({
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15, cachedContentTokenCount: 0 },
    });
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 0 });
  });

  it.each([
    ["ない", {}],
    ["null", { cachedContentTokenCount: null }],
    ["文字列", { cachedContentTokenCount: "8" }],
    ["負の数", { cachedContentTokenCount: -1 }],
  ])("cachedContentTokenCount が報告されない・読めないとき（%s）はキーを作らない", (_label, extra) => {
    const result = provider.parseResponse({
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15, ...extra },
    });
    expect(Object.keys(result.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
  });

  it("ストリーミングのチャンクからも入れる", () => {
    const result = provider.parseStreamChunk(undefined, JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, totalTokenCount: 5040, cachedContentTokenCount: 4800 },
    }));
    expect(result?.usage).toEqual({ promptTokens: 5000, completionTokens: 40, totalTokens: 5040, cacheReadTokens: 4800 });
  });
});

describe("AiCore: usage とプロンプトキャッシュ", () => {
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

  it("非ストリーミング: promptTokens は入力全体で、イベントの detail も同じ値になる", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(anthropicAnswer({
      input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 8675, output_tokens: 256,
    })));
    const core = new AiCore();
    core.provider = "anthropic";
    const details: unknown[] = [];
    core.addEventListener("ai-agent:usage-changed", e => details.push((e as CustomEvent).detail));

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256, stream: false });

    const expected = { promptTokens: 8729, completionTokens: 256, totalTokens: 8985, cacheReadTokens: 8675, cacheCreationTokens: 0 };
    expect(core.usage).toEqual(expected);
    expect(details.at(-1)).toEqual(expected);
    // remote の wire に載る値: undefined を含まない JsonValue であること。
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("ストリーミング（実 API の形）: message_delta が入力側を繰り返しても、二重には数えない", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 42, cache_creation_input_tokens: 0, cache_read_input_tokens: 7436, output_tokens: 2 } } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 42, cache_creation_input_tokens: 0, cache_read_input_tokens: 7436, output_tokens: 22, output_tokens_details: { thinking_tokens: 0 } } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-haiku-5-5", maxTokens: 256 });

    expect(core.usage).toEqual({ promptTokens: 7478, completionTokens: 22, totalTokens: 7500, cacheReadTokens: 7436, cacheCreationTokens: 0 });
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("ストリーミング: message_delta が output_tokens だけなら、入力側は message_start の値が残る", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 54, cache_creation_input_tokens: 12, cache_read_input_tokens: 8675, output_tokens: 1 } } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 256 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256 });

    expect(core.usage).toEqual({ promptTokens: 8741, completionTokens: 256, totalTokens: 8997, cacheReadTokens: 8675, cacheCreationTokens: 12 });
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("ストリーミング: message_delta が入力側の後の値を報告したら、3 つまとめて置き換わる", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 1 } } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 60, cache_creation_input_tokens: 0, cache_read_input_tokens: 150, output_tokens: 9 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256 });

    expect(core.usage).toEqual({ promptTokens: 210, completionTokens: 9, totalTokens: 219, cacheReadTokens: 150, cacheCreationTokens: 0 });
  });

  it("ストリーミング: input_tokens のない message_delta のキャッシュ分では、入力側を変えない", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      sse("message_start", { type: "message_start", message: { usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 1 } } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 150 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("hello", { model: "claude-opus-5-5", maxTokens: 256 });

    // promptTokens（154）は、横にある 3 つの値の和のまま。
    expect(core.usage).toEqual({ promptTokens: 154, completionTokens: 9, totalTokens: 163, cacheReadTokens: 100, cacheCreationTokens: 0 });
  });

  it("tool の往復: ターンごとの入力全体とキャッシュ分を合計する", async () => {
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

    // 1 回目 910（10 + 900 + 0）、2 回目 970（30 + 40 + 900）。
    expect(core.usage).toEqual({
      promptTokens: 1880, completionTokens: 25, totalTokens: 1905, cacheReadTokens: 900, cacheCreationTokens: 940,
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

    expect(core.usage).toEqual({ promptTokens: 940, completionTokens: 25, totalTokens: 965, cacheReadTokens: 900 });
    expect(Object.keys(core.usage!).sort()).toEqual(["cacheReadTokens", "completionTokens", "promptTokens", "totalTokens"]);
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("OpenAI: キャッシュから読んだ分が usage に入り、promptTokens は変わらない", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 8 } },
    }));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hello", { model: "gpt-4o", stream: false });

    expect(core.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheReadTokens: 8 });
    expect(describeNonJsonValue(core.usage)).toBeNull();
  });

  it("キャッシュ分を報告しない応答では、キーを作らない（OpenAI）", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hello", { model: "gpt-4o", stream: false });

    expect(Object.keys(core.usage!).sort()).toEqual(["completionTokens", "promptTokens", "totalTokens"]);
  });

  it("Google: キャッシュから読んだ分が usage に入る", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, totalTokenCount: 5040, cachedContentTokenCount: 4800 },
    }));
    const core = new AiCore();
    core.provider = "google";

    await core.send("hello", { model: "gemini-x", stream: false });

    expect(core.usage).toEqual({ promptTokens: 5000, completionTokens: 40, totalTokens: 5040, cacheReadTokens: 4800 });
  });

  it("どの provider でも、キャッシュ分は promptTokens を超えない（内訳だから）", async () => {
    const cases: Array<[string, string, unknown]> = [
      ["anthropic", "claude-opus-5-5", anthropicAnswer({ input_tokens: 42, cache_creation_input_tokens: 100, cache_read_input_tokens: 7436, output_tokens: 24 })],
      ["openai", "gpt-4o", { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 2006, completion_tokens: 300, total_tokens: 2306, prompt_tokens_details: { cached_tokens: 1920 } } }],
      ["google", "gemini-x", { candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, totalTokenCount: 5040, cachedContentTokenCount: 4800 } }],
    ];
    for (const [provider, model, answer] of cases) {
      fetchSpy.mockResolvedValueOnce(jsonResponse(answer));
      const core = new AiCore();
      core.provider = provider;
      await core.send("hello", { model, stream: false, maxTokens: 100 });
      const usage = core.usage!;
      expect((usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0), provider).toBeLessThanOrEqual(usage.promptTokens);
    }
  });
});
