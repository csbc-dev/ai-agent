import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AiCore } from "../src/core/AiCore";
import { OpenAiProvider } from "../src/providers/OpenAiProvider";
import { AnthropicProvider } from "../src/providers/AnthropicProvider";
import { AzureOpenAiProvider } from "../src/providers/AzureOpenAiProvider";
import { GoogleProvider } from "../src/providers/GoogleProvider";
import { toStreamChunkError } from "../src/providers/streamError";
import type { IAiProvider } from "../src/types";

// HTTP 200 で始まったストリームが、答えを出し切らずに終わる場合。
// - プロバイダーがストリームの中でエラーを知らせる（Anthropic の `event: error` など）。
// - 終了の合図も終了理由もないまま、応答が閉じる（中継サーバーの打ち切りなど）。
// どちらも、途中までの文を成功として履歴に入れず、失敗（error、巻き戻し、null）にする。

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        // 応答そのものは正常に閉じる。
        controller.close();
      },
    }),
    json: () => Promise.reject(new Error("streaming")),
    text: () => Promise.reject(new Error("streaming")),
  } as unknown as Response;
}

const data = (payload: unknown) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
const event = (name: string, payload: unknown) => `event: ${name}\n${data(payload)}`;

const openAiDelta = (content: string) => data({ choices: [{ delta: { content } }] });
const anthropicDelta = (text: string) => event("content_block_delta", {
  type: "content_block_delta", index: 0, delta: { type: "text_delta", text },
});
const anthropicOverloaded = event("error", {
  type: "error", error: { type: "overloaded_error", message: "Overloaded" },
});

interface Observed {
  core: AiCore;
  contents: string[];
  errors: unknown[];
}

function observe(provider: string | IAiProvider): Observed {
  const core = new AiCore();
  core.provider = provider;
  const contents: string[] = [];
  const errors: unknown[] = [];
  core.addEventListener("ai-agent:content-changed", (e) => contents.push((e as CustomEvent).detail));
  core.addEventListener("ai-agent:error", (e) => errors.push((e as CustomEvent).detail));
  return { core, contents, errors };
}

function expectFailed(observed: Observed, message: RegExp, partial: string): void {
  const { core, contents, errors } = observed;
  expect(core.error).toMatchObject({ name: "AiStreamError" });
  expect((core.error as { message: string }).message).toMatch(message);
  expect(core.originalError).toBeInstanceOf(Error);
  expect(errors.at(-1)).toBe(core.error);
  // 失敗なので、この send() が足した発言は残らない。
  expect(core.messages).toEqual([]);
  expect(core.finishReason).toBeNull();
  expect(core.loading).toBe(false);
  expect(core.streaming).toBe(false);
  // 途中までの文は content に残り、最後の content-changed も同じ文を知らせる。
  expect(core.content).toBe(partial);
  expect(contents.at(-1)).toBe(partial);
}

describe("ストリームの途中の失敗", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  describe("プロバイダーがストリームの中で知らせたエラーは、send() の失敗になる", () => {
    it("Anthropic: 文の差分の後の event: error", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([anthropicDelta("Hel"), anthropicOverloaded]));
      const observed = observe("anthropic");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, /The provider reported an error in the stream: overloaded_error: Overloaded/, "Hel");
    });

    it("Anthropic: 最初のイベントがエラーでも、空の assistant は履歴に入らない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([anthropicOverloaded]));
      const observed = observe("anthropic");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, /overloaded_error: Overloaded/, "");
    });

    it("OpenAI: choices の代わりに error を持つチャンク", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        openAiDelta("Hel"),
        data({ error: { message: "The server had an error", type: "server_error", param: null, code: null } }),
      ]));
      const observed = observe("openai");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, /server_error: The server had an error/, "Hel");
    });

    it("Google: candidates の代わりに error を持つチャンク", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        data({ candidates: [{ content: { parts: [{ text: "Hel" }] } }] }),
        data({ error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" } }),
      ]));
      const observed = observe("google");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, /UNAVAILABLE: The model is overloaded\./, "Hel");
    });

    it("自作プロバイダーが error を返した場合も同じ", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([data("token"), data("boom")]));
      const observed = observe({
        buildRequest: () => ({ url: "https://example.test", headers: {}, body: "{}" }),
        parseResponse: () => ({ content: "" }),
        parseStreamChunk: (_event, text) => (
          text === "boom" ? { error: { message: "backend failed" }, done: true } : { delta: text, done: false }
        ),
      });

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, /The provider reported an error in the stream: backend failed$/, "token");
    });

    it("失敗の後の send() は、きれいな履歴から始まる", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([anthropicDelta("Hel"), anthropicOverloaded]));
      fetchSpy.mockResolvedValueOnce(streamResponse([
        anthropicDelta("Hello"),
        event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
        event("message_stop", { type: "message_stop" }),
      ]));
      const { core } = observe("anthropic");

      await core.send("Hi", { model: "m" });
      await expect(core.send("Hi again", { model: "m" })).resolves.toBe("Hello");

      expect(core.error).toBeNull();
      const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
      expect(body.messages).toEqual([{ role: "user", content: "Hi again" }]);
    });
  });

  describe("終了の合図も終了理由もなく閉じたストリームは、send() の失敗になる", () => {
    const cutOff = /The response stream ended before the provider reported the end of the answer\./;

    it("OpenAI: finish_reason も [DONE] もない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([openAiDelta("Hello"), openAiDelta(" wor")]));
      const observed = observe("openai");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, cutOff, "Hello wor");
    });

    it("Anthropic: message_delta（stop_reason）も message_stop もない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([anthropicDelta("Hello"), anthropicDelta(" wor")]));
      const observed = observe("anthropic");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, cutOff, "Hello wor");
    });

    it("イベントが 1 つもない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([]));
      const observed = observe("openai");

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, cutOff, "");
    });

    it("ツールの引数の途中で切れたら、ハンドラーを呼ばず、次の要求も出さない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        event("content_block_start", {
          type: "content_block_start", index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
        }),
        event("content_block_delta", {
          type: "content_block_delta", index: 0,
          delta: { type: "input_json_delta", partial_json: '{"city": "To' },
        }),
      ]));
      const handler = vi.fn(() => "sunny");
      const observed = observe("anthropic");

      await expect(observed.core.send("Weather?", {
        model: "m",
        tools: [{ name: "lookup", description: "", parameters: {}, handler }],
      })).resolves.toBeNull();

      expect(handler).not.toHaveBeenCalled();
      // 切れた引数の解析エラーをツールの答えにして、2 回目の要求を出していた。
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expectFailed(observed, cutOff, "");
    });

    it("自作プロバイダーが done も finishReason も返さない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([data("token")]));
      const observed = observe({
        buildRequest: () => ({ url: "https://example.test", headers: {}, body: "{}" }),
        parseResponse: () => ({ content: "" }),
        parseStreamChunk: (_event, text) => ({ delta: text, done: false }),
      });

      await expect(observed.core.send("Hi", { model: "m" })).resolves.toBeNull();

      expectFailed(observed, cutOff, "token");
    });
  });

  describe("どちらか一方の合図があれば、答えは終わっている", () => {
    it("OpenAI 互換: finish_reason はあるが [DONE] がない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        openAiDelta("Hello"),
        data({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      ]));
      const { core } = observe("openai");

      await expect(core.send("Hi", { model: "m" })).resolves.toBe("Hello");
      expect(core.error).toBeNull();
      expect(core.finishReason).toBe("stop");
    });

    it("[DONE] はあるが finish_reason がない", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([openAiDelta("Hello"), data("[DONE]")]));
      const { core } = observe("openai");

      await expect(core.send("Hi", { model: "m" })).resolves.toBe("Hello");
      expect(core.error).toBeNull();
      expect(core.finishReason).toBeNull();
    });

    it("空行で閉じていない末尾の [DONE] も終了の合図に数える", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([openAiDelta("Hello"), "data: [DONE]"]));
      const { core } = observe("openai");

      await expect(core.send("Hi", { model: "m" })).resolves.toBe("Hello");
      expect(core.error).toBeNull();
    });

    it("Gemini: 終了の合図はなく、finishReason で終わる", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        data({ candidates: [{ content: { parts: [{ text: "Hello" }] }, finishReason: "STOP" }] }),
      ]));
      const { core } = observe("google");

      await expect(core.send("Hi", { model: "m" })).resolves.toBe("Hello");
      expect(core.finishReason).toBe("stop");
    });

    it("Gemini: プロンプトが遮断された応答（candidates なし、promptFeedback.blockReason）は拒否として成功する", async () => {
      fetchSpy.mockResolvedValueOnce(streamResponse([
        data({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 4, totalTokenCount: 4 } }),
      ]));
      const { core } = observe("google");

      await expect(core.send("Hi", { model: "m" })).resolves.toBe("");
      expect(core.error).toBeNull();
      expect(core.finishReason).toBe("safety");
      expect(core.messages.at(-1)).toEqual({ role: "assistant", content: "", finishReason: "safety" });
    });
  });

  describe("parseStreamChunk の error", () => {
    it("Anthropic: event: error を { type, message } にする", () => {
      const result = new AnthropicProvider().parseStreamChunk(
        "error",
        JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
      );
      expect(result).toEqual({ error: { type: "overloaded_error", message: "Overloaded" }, done: true });
    });

    it("Anthropic: event 名がなくても type: \"error\" の data で判定する", () => {
      const result = new AnthropicProvider().parseStreamChunk(
        undefined,
        JSON.stringify({ type: "error", error: { type: "api_error", message: "Internal server error" } }),
      );
      expect(result).toEqual({ error: { type: "api_error", message: "Internal server error" }, done: true });
    });

    it("Anthropic: event: error の data が JSON でなくても、失敗として知らせる", () => {
      const result = new AnthropicProvider().parseStreamChunk("error", "upstream connect error");
      expect(result).toEqual({ error: { message: "upstream connect error" }, done: true });
    });

    it("OpenAI / Azure: error オブジェクトを { type, message } にする", () => {
      const chunk = JSON.stringify({ error: { message: "boom", type: "server_error", code: null } });
      expect(new OpenAiProvider().parseStreamChunk(undefined, chunk))
        .toEqual({ error: { type: "server_error", message: "boom" }, done: true });
      expect(new AzureOpenAiProvider().parseStreamChunk(undefined, chunk))
        .toEqual({ error: { type: "server_error", message: "boom" }, done: true });
    });

    it("OpenAI: error が文字列だけのチャンク（互換サーバー）", () => {
      expect(new OpenAiProvider().parseStreamChunk(undefined, JSON.stringify({ error: "model not loaded" })))
        .toEqual({ error: { message: "model not loaded" }, done: true });
    });

    it("OpenAI: error: null を持つ通常のチャンクは、エラーにしない", () => {
      const result = new OpenAiProvider().parseStreamChunk(
        undefined,
        JSON.stringify({ error: null, choices: [{ delta: { content: "ok" } }] }),
      );
      expect(result).toMatchObject({ delta: "ok", done: false });
      expect(result?.error).toBeUndefined();
    });

    it("Google: status を type にする", () => {
      const result = new GoogleProvider().parseStreamChunk(
        undefined,
        JSON.stringify({ error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } }),
      );
      expect(result).toEqual({ error: { type: "RESOURCE_EXHAUSTED", message: "Quota exceeded" }, done: true });
    });

    it("message のない error は、その中身の JSON を message にする", () => {
      const result = new OpenAiProvider().parseStreamChunk(undefined, JSON.stringify({ error: { code: "E42" } }));
      expect(result).toEqual({ error: { type: "E42", message: '{"code":"E42"}' }, done: true });
    });
  });

  describe("toStreamChunkError: 形の崩れた error でも、失敗を取りこぼさない", () => {
    it("JSON にできないオブジェクト（循環）は、決まった文言を message にする", () => {
      const cyclic: Record<string, unknown> = { status: "UNAVAILABLE" };
      cyclic.self = cyclic;
      expect(toStreamChunkError(cyclic)).toEqual({
        type: "UNAVAILABLE",
        message: "The provider reported an error without a message.",
      });
    });

    it("オブジェクトでも文字列でもない値は、決まった文言を message にする", () => {
      for (const payload of [null, undefined, 42, true, ""]) {
        expect(toStreamChunkError(payload)).toEqual({ message: "The provider reported an error without a message." });
      }
    });

    it("type は type / status / code のうち最初の文字列。数の code は type にしない", () => {
      expect(toStreamChunkError({ code: 503, message: "m", status: "UNAVAILABLE" })).toEqual({ type: "UNAVAILABLE", message: "m" });
      expect(toStreamChunkError({ code: 503, message: "m" })).toEqual({ message: "m" });
    });
  });

  describe("Google: promptFeedback.blockReason", () => {
    it("非ストリーミングの応答でも finishReason になる", () => {
      const parsed = new GoogleProvider().parseResponse({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
      expect(parsed.content).toBe("");
      expect(parsed.finishReason).toBe("safety");
    });

    it("OTHER や未知の値は \"other\"", () => {
      const provider = new GoogleProvider();
      expect(provider.parseResponse({ promptFeedback: { blockReason: "OTHER" } }).finishReason).toBe("other");
      expect(provider.parseResponse({ promptFeedback: { blockReason: "SOMETHING_NEW" } }).finishReason).toBe("other");
    });

    it("candidate に finishReason があれば、そちらを使う", () => {
      const parsed = new GoogleProvider().parseResponse({
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        promptFeedback: { blockReason: "SAFETY" },
      });
      expect(parsed.finishReason).toBe("stop");
    });
  });
});
