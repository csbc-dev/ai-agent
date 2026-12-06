import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ClientTransport, ServerTransport, ClientMessage, ServerMessage } from "@wc-bindable/remote";
import { RemoteShellProxy } from "@wc-bindable/remote";
import { Ai } from "../src/components/Ai";
import { AiCore } from "../src/core/AiCore";
import { AnthropicProvider } from "../src/providers/AnthropicProvider";
import { OpenAiProvider } from "../src/providers/OpenAiProvider";
import { AzureOpenAiProvider } from "../src/providers/AzureOpenAiProvider";
import { GoogleProvider } from "../src/providers/GoogleProvider";
import { registerComponents } from "../src/registerComponents";
import type { IAiProvider, AiProviderOptions } from "../src/types";

registerComponents();

// providerOptions: provider 固有の項目（Anthropic の thinking / effort、
// anthropic-beta ヘッダなど）を、provider が組み立てた要求に足す口。
// Core のプロパティで、send の option でも wcBindable の宣言でもない。
// だから remote mode ではページから届く経路がない。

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

const anthropicAnswer = (text: string) => jsonResponse({
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 },
});

const openAiAnswer = (text: string) => jsonResponse({
  choices: [{ message: { content: text }, finish_reason: "stop" }],
});

const googleAnswer = (text: string) => jsonResponse({
  candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
});

describe("AiCore.providerOptions", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 送った要求（n 番目）の本文とヘッダ。 */
  const sent = (n = 0): { body: Record<string, any>; headers: Record<string, string>; url: string } => {
    const [url, init] = fetchSpy.mock.calls[n] as [string, RequestInit];
    return { url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> };
  };

  describe("本文（body）", () => {
    it("provider が持たない項目を本文に足す（Anthropic の thinking / output_config.effort）", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        anthropic: { body: { thinking: { type: "adaptive" }, output_config: { effort: "low" } } },
      };

      await core.send("Hi", { model: "claude-opus-5-5", maxTokens: 100, stream: false, system: "S" });

      const { body } = sent();
      expect(body.thinking).toEqual({ type: "adaptive" });
      expect(body.output_config).toEqual({ effort: "low" });
      // provider が組み立てた項目はそのまま。
      expect(body.model).toBe("claude-opus-5-5");
      expect(body.max_tokens).toBe(100);
      expect(body.system).toBe("S");
      expect(body.messages).toEqual([{ role: "user", content: "Hi" }]);
    });

    it("provider が組み立てた項目は置き換えない（model / messages / max_tokens / stream / system / temperature）", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        anthropic: {
          body: {
            model: "another-model",
            messages: [{ role: "user", content: "injected" }],
            max_tokens: 999999,
            stream: true,
            system: "injected",
            temperature: 0,
          },
        },
      };

      await core.send("Hi", { model: "claude-opus-5-5", maxTokens: 100, stream: false, system: "S", temperature: 1 });

      const { body } = sent();
      expect(body).toEqual({
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: "Hi" }],
        max_tokens: 100,
        stream: false,
        system: "S",
        temperature: 1,
      });
    });

    it("tools / tool_choice も置き換えない（配列は混ぜない）", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        anthropic: { body: { tools: [{ name: "injected", input_schema: {} }], tool_choice: { type: "any" } } },
      };

      await core.send("Hi", {
        model: "claude-opus-5-5", stream: false, maxTokens: 100, toolChoice: "auto",
        tools: [{ name: "real", description: "d", parameters: { type: "object", properties: {} }, handler: () => "x" }],
      });

      const { body } = sent();
      expect(body.tools).toEqual([{ name: "real", description: "d", input_schema: { type: "object", properties: {} } }]);
      expect(body.tool_choice).toEqual({ type: "auto" });
    });

    it("入れ子のオブジェクトは同じ規則で混ぜる: responseSchema の output_config.format の横に effort が入る", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("{}"));
      const schema = { type: "object", properties: {}, additionalProperties: false };
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        anthropic: { body: { output_config: { effort: "high", format: { type: "injected" } } } },
      };

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100, responseSchema: schema });

      // format は provider のもの（置き換えない）。effort は足される。
      expect(sent().body.output_config).toEqual({
        format: { type: "json_schema", schema },
        effort: "high",
      });
    });

    it("option を渡さなかった項目は providerOptions の値が入り、渡せば option が勝つ（値を固定する口ではない）", async () => {
      fetchSpy.mockResolvedValue(openAiAnswer("ok"));
      const core = new AiCore();
      core.provider = "openai";
      core.providerOptions = { openai: { body: { temperature: 0.2, reasoning_effort: "low" } } };

      await core.send("Hi", { model: "gpt-x", stream: false });
      expect(sent(0).body.temperature).toBe(0.2);
      expect(sent(0).body.reasoning_effort).toBe("low");

      await core.send("Hi", { model: "gpt-x", stream: false, temperature: 0.9 });
      expect(sent(1).body.temperature).toBe(0.9);
      expect(sent(1).body.reasoning_effort).toBe("low");
    });

    it("Google は generationConfig の中に混ぜる", async () => {
      fetchSpy.mockResolvedValueOnce(googleAnswer("ok"));
      const core = new AiCore();
      core.provider = "google";
      core.providerOptions = {
        google: { body: { generationConfig: { thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 1 } } },
      };

      await core.send("Hi", { model: "gemini-x", stream: false, maxTokens: 50 });

      const { body } = sent();
      expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
      expect(body.generationConfig.maxOutputTokens).toBe(50);
    });

    it("tool ループの各要求に入る", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({
        content: [{ type: "tool_use", id: "t1", name: "now", input: {} }],
        stop_reason: "tool_use",
      }));
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("done"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" } }, headers: { "anthropic-beta": "b1" } } };

      const result = await core.send("Hi", {
        model: "claude-opus-5-5", stream: false, maxTokens: 100,
        tools: [{ name: "now", description: "d", parameters: { type: "object", properties: {} }, handler: () => "12:00" }],
      });

      expect(result).toBe("done");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      for (const n of [0, 1]) {
        expect(sent(n).body.thinking).toEqual({ type: "adaptive" });
        expect(sent(n).headers["anthropic-beta"]).toBe("b1");
      }
    });
  });

  describe("ヘッダ（headers）", () => {
    it("provider が送らないヘッダを足す", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = { anthropic: { headers: { "anthropic-beta": "feature-2026-01-01", "X-Gateway-Tag": "t" } } };

      // 送り先はゲートウェイ（公式の endpoint ではないので、ブラウザ用のヘッダは付かない）。
      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100, apiKey: "k", baseUrl: "https://gateway.example" });

      expect(sent().url).toBe("https://gateway.example/v1/messages");
      expect(sent().headers).toEqual({
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "k",
        "anthropic-beta": "feature-2026-01-01",
        "X-Gateway-Tag": "t",
      });
    });

    it("provider が送るヘッダは置き換えない（大文字小文字を区別しない）", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        anthropic: { headers: { "Anthropic-Version": "1999-01-01", "content-type": "text/plain" } },
      };

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });

      expect(sent().headers).toEqual({
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      });
    });

    it("headers だけのときは本文に触れない", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      const plain = new AnthropicProvider().buildRequest(
        [{ role: "user", content: "Hi" }], { model: "claude-opus-5-5", stream: false, maxTokens: 100 });
      core.providerOptions = { anthropic: { headers: { "anthropic-beta": "b" } } };

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });

      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(init.body).toBe(plain.body);
    });

    for (const name of ["Authorization", "authorization", "x-api-key", "X-Api-Key", "api-key", "x-goog-api-key"]) {
      it(`キーを運ぶヘッダ（${name}）は受け付けない`, () => {
        const core = new AiCore();
        expect(() => { core.providerOptions = { anthropic: { headers: { [name]: "secret" } } }; })
          .toThrow(/carries the provider's API key.*`apiKey` option/);
        expect(core.providerOptions).toBeNull();
      });
    }
  });

  describe("どの provider の項目を使うか", () => {
    it("今の provider の名前の項目だけを使う", async () => {
      fetchSpy.mockResolvedValue(openAiAnswer("ok"));
      const core = new AiCore();
      core.provider = "openai";
      core.providerOptions = {
        anthropic: { body: { thinking: { type: "adaptive" } }, headers: { "anthropic-beta": "b" } },
        openai: { body: { reasoning_effort: "low" } },
      };

      await core.send("Hi", { model: "gpt-x", stream: false });

      const { body, headers } = sent();
      expect(body.reasoning_effort).toBe("low");
      expect(body).not.toHaveProperty("thinking");
      expect(headers).not.toHaveProperty("anthropic-beta");
    });

    it("provider を切り替えると、使う項目も切り替わる", async () => {
      const core = new AiCore();
      core.providerOptions = {
        anthropic: { body: { thinking: { type: "adaptive" } } },
        openai: { body: { reasoning_effort: "low" } },
      };

      core.provider = "anthropic";
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("a"));
      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });
      expect(sent(0).body.thinking).toEqual({ type: "adaptive" });
      expect(sent(0).body).not.toHaveProperty("reasoning_effort");

      core.provider = "openai";
      core.messages = [];
      fetchSpy.mockResolvedValueOnce(openAiAnswer("b"));
      await core.send("Hi", { model: "gpt-x", stream: false });
      expect(sent(1).body.reasoning_effort).toBe("low");
      expect(sent(1).body).not.toHaveProperty("thinking");
    });

    it("組み込みの provider の名前は provider 属性の値と同じ", () => {
      expect(new OpenAiProvider().name).toBe("openai");
      expect(new AnthropicProvider().name).toBe("anthropic");
      expect(new AzureOpenAiProvider().name).toBe("azure-openai");
      expect(new GoogleProvider().name).toBe("google");
    });

    it("azure-openai は openai の項目を使わない", async () => {
      fetchSpy.mockResolvedValueOnce(openAiAnswer("ok"));
      const core = new AiCore();
      core.provider = "azure-openai";
      core.providerOptions = {
        openai: { body: { from: "openai" } },
        "azure-openai": { body: { from: "azure" } },
      };

      await core.send("Hi", { model: "dep", stream: false, baseUrl: "https://x.openai.azure.com" });

      expect(sent().body.from).toBe("azure");
    });

    it("インスタンスで設定した provider にも、その name の項目を使う", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = new AnthropicProvider();
      core.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" } } } };

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });

      expect(sent().body.thinking).toEqual({ type: "adaptive" });
    });

    const customProvider = (name?: string): IAiProvider => ({
      ...(name !== undefined ? { name } : {}),
      buildRequest: () => ({ url: "https://custom.example/v1", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: 1 }) }),
      parseResponse: () => ({ content: "ok" }),
      parseStreamChunk: () => null,
    });

    it("自作の provider は、name を持てばその名前の項目を受け取る", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const core = new AiCore();
      core.provider = customProvider("mine");
      core.providerOptions = { mine: { body: { extra: true }, headers: { "X-Mine": "1" } } };

      await core.send("Hi", { model: "m", stream: false });

      expect(sent().body).toEqual({ q: 1, extra: true });
      expect(sent().headers["X-Mine"]).toBe("1");
    });

    it("name のない自作の provider には何も足さない", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const core = new AiCore();
      core.provider = customProvider();
      core.providerOptions = { undefined: { body: { extra: true } }, mine: { body: { extra: true } } };

      await core.send("Hi", { model: "m", stream: false });

      expect(sent().body).toEqual({ q: 1 });
    });

    it("Object.prototype のメンバー名（constructor など）を name に持つ provider に、項目がなければ何も足さない", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const core = new AiCore();
      core.provider = customProvider("constructor");
      core.providerOptions = { mine: { body: { extra: true } } };

      await core.send("Hi", { model: "m", stream: false });

      expect(sent().body).toEqual({ q: 1 });
      expect(core.error).toBeNull();
    });

    it("本文が JSON のオブジェクトでない provider に body を足そうとすると、send は error で終わる", async () => {
      const core = new AiCore();
      core.provider = {
        name: "mine",
        buildRequest: () => ({ url: "https://custom.example/v1", headers: {}, body: "not json" }),
        parseResponse: () => ({ content: "ok" }),
        parseStreamChunk: () => null,
      };
      core.providerOptions = { mine: { body: { extra: true } } };

      await expect(core.send("Hi", { model: "m", stream: false })).resolves.toBeNull();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(core.error).toMatchObject({ message: expect.stringContaining("providerOptions.mine.body cannot be applied") });
    });
  });

  describe("値の保持と検証", () => {
    it("初期値は null。null / undefined で消せる", async () => {
      fetchSpy.mockResolvedValue(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      expect(core.providerOptions).toBeNull();

      core.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" } } } };
      core.providerOptions = null;
      expect(core.providerOptions).toBeNull();
      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });
      expect(sent(0).body).not.toHaveProperty("thinking");

      core.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" } } } };
      core.providerOptions = undefined;
      expect(core.providerOptions).toBeNull();
    });

    it("設定時の写しを持つ: あとから元のオブジェクトを変えても要求は変わらない", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      const options = { anthropic: { body: { output_config: { effort: "low" } }, headers: { "anthropic-beta": "b1" } } };
      core.providerOptions = options;

      options.anthropic.body.output_config.effort = "max";
      options.anthropic.headers["anthropic-beta"] = "b2";
      (options.anthropic.body as Record<string, unknown>).added = true;

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });

      expect(sent().body.output_config).toEqual({ effort: "low" });
      expect(sent().body).not.toHaveProperty("added");
      expect(sent().headers["anthropic-beta"]).toBe("b1");
    });

    it("読み出した値は凍結されていて、その場では書き換えられない", () => {
      const core = new AiCore();
      core.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" }, list: [{ a: 1 }] }, headers: { "X-A": "1" } } };
      const value = core.providerOptions!;

      expect(value).toEqual({ anthropic: { body: { thinking: { type: "adaptive" }, list: [{ a: 1 }] }, headers: { "X-A": "1" } } });
      expect(Object.isFrozen(value)).toBe(true);
      expect(Object.isFrozen(value.anthropic)).toBe(true);
      expect(Object.isFrozen(value.anthropic.body)).toBe(true);
      expect(Object.isFrozen(value.anthropic.body!.thinking)).toBe(true);
      expect(Object.isFrozen(value.anthropic.body!.list)).toBe(true);
      expect(Object.isFrozen((value.anthropic.body!.list as unknown[])[0])).toBe(true);
      expect(Object.isFrozen(value.anthropic.headers)).toBe(true);
    });

    it("要求のたびに本文へ足しても、保持している値は変わらない", async () => {
      fetchSpy.mockResolvedValue(anthropicAnswer("{}"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = { anthropic: { body: { output_config: { effort: "low" } } } };
      const schema = { type: "object", properties: {}, additionalProperties: false };

      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100, responseSchema: schema });
      await core.send("Hi", { model: "claude-opus-5-5", stream: false, maxTokens: 100 });

      expect(core.providerOptions).toEqual({ anthropic: { body: { output_config: { effort: "low" } } } });
      expect(sent(1).body.output_config).toEqual({ effort: "low" });
    });

    it("値が undefined のキーは、ないものとして扱う", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = {
        openai: undefined,
        anthropic: { body: { thinking: undefined, output_config: { effort: "low", format: undefined } }, headers: undefined },
      } as unknown as AiProviderOptions;

      expect(core.providerOptions).toEqual({ anthropic: { body: { output_config: { effort: "low" } } } });
      expect(Object.keys(core.providerOptions!)).toEqual(["anthropic"]);
      expect(Object.keys(core.providerOptions!.anthropic)).toEqual(["body"]);
      expect(Object.keys(core.providerOptions!.anthropic.body!)).toEqual(["output_config"]);
    });

    const refused: Array<[string, unknown, RegExp]> = [
      ["オブジェクトでない値", "anthropic", /providerOptions must be an object keyed by provider name/],
      ["配列", [], /providerOptions must be an object keyed by provider name/],
      ["provider の項目がオブジェクトでない", { anthropic: "x" }, /providerOptions\.anthropic must be an object with `body` and \/ or `headers`/],
      ["provider 名を挟まずに body を書いた", { body: { thinking: { type: "adaptive" } } }, /providerOptions\.body\.thinking is not a known key/],
      ["項目の知らないキー（header）", { anthropic: { header: {} } }, /providerOptions\.anthropic\.header is not a known key/],
      ["body がオブジェクトでない", { anthropic: { body: [] } }, /providerOptions\.anthropic\.body must be an object of request body fields/],
      ["body の中の関数", { anthropic: { body: { a: { b: () => 1 } } } }, /providerOptions\.anthropic\.body\.a\.b must be JSON data.*got a function/],
      ["body の中の NaN", { anthropic: { body: { a: NaN } } }, /providerOptions\.anthropic\.body\.a must be JSON data; got NaN/],
      ["body の中の Date", { anthropic: { body: { a: new Date(0) } } }, /providerOptions\.anthropic\.body\.a must be JSON data.*got a Date instance/],
      ["body の配列の中の undefined", { anthropic: { body: { a: [1, undefined] } } }, /providerOptions\.anthropic\.body\.a\[1\] must be JSON data; got undefined/],
      ["body の中の __proto__ キー", { anthropic: { body: JSON.parse('{"a":{"__proto__":{"x":1}}}') } }, /providerOptions\.anthropic\.body\.a: "__proto__" is not accepted/],
      ["headers がオブジェクトでない", { anthropic: { headers: "x" } }, /providerOptions\.anthropic\.headers must be an object of header names/],
      ["文字列でないヘッダの値", { anthropic: { headers: { "X-A": 1 } } }, /providerOptions\.anthropic\.headers\.X-A must be a string; got 1/],
      ["ヘッダ名として使えない名前", { anthropic: { headers: { "X A": "1" } } }, /"X A" is not a valid header name/],
    ];
    for (const [title, value, message] of refused) {
      it(`受け付けない: ${title}`, () => {
        const core = new AiCore();
        core.providerOptions = { anthropic: { body: { kept: true } } };
        expect(() => { core.providerOptions = value as AiProviderOptions; }).toThrow(message);
        // 失敗した代入は、前の値を変えない。
        expect(core.providerOptions).toEqual({ anthropic: { body: { kept: true } } });
      });
    }

    it("受け付けない: 循環参照", () => {
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      const core = new AiCore();
      expect(() => { core.providerOptions = { anthropic: { body: { loop } } }; })
        .toThrow(/providerOptions\.anthropic\.body\.loop\.self is a circular reference/);
    });

    it("同じオブジェクトを 2 か所で使うのは循環ではない", () => {
      const shared = { type: "adaptive" };
      const core = new AiCore();
      core.providerOptions = { anthropic: { body: { a: shared, b: shared } } };
      expect(core.providerOptions).toEqual({ anthropic: { body: { a: { type: "adaptive" }, b: { type: "adaptive" } } } });
    });
  });

  describe("ページから届く経路がない", () => {
    it("wcBindable の宣言に入っていない", () => {
      expect(JSON.stringify(AiCore.wcBindable)).not.toContain("providerOptions");
      expect(JSON.stringify(Ai.wcBindable)).not.toContain("providerOptions");
    });

    it("send の option に providerOptions を入れても、要求には入らない", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";

      await core.send("Hi", {
        model: "claude-opus-5-5", stream: false, maxTokens: 100,
        providerOptions: { anthropic: { body: { thinking: { type: "adaptive" } }, headers: { "X-Injected": "1" } } },
      } as any);

      expect(sent().body).not.toHaveProperty("thinking");
      expect(sent().body).not.toHaveProperty("providerOptions");
      expect(sent().headers).not.toHaveProperty("X-Injected");
      expect(core.providerOptions).toBeNull();
    });

    function createTransportPair(): { client: ClientTransport; server: ServerTransport } {
      let clientHandler: ((msg: ServerMessage) => void) | null = null;
      let serverHandler: ((msg: ClientMessage) => void) | null = null;
      const wire = <T>(msg: T): T => JSON.parse(JSON.stringify(msg));
      return {
        client: {
          send: (msg) => { if (serverHandler) Promise.resolve().then(() => serverHandler!(wire(msg))); },
          onMessage: (handler) => { clientHandler = handler; },
        },
        server: {
          send: (msg) => { if (clientHandler) Promise.resolve().then(() => clientHandler!(wire(msg))); },
          onMessage: (handler) => { serverHandler = handler; },
        },
      };
    }

    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };

    it("remote: 手書きの set / cmd は拒否され、サーバーの値は変わらない。sync にも載らない", async () => {
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = { anthropic: { body: { output_config: { effort: "low" } }, headers: { "X-Server-Only": "s3cr3t-tag" } } };

      const { client, server } = createTransportPair();
      const shell = new RemoteShellProxy(core, server);
      const frames: ServerMessage[] = [];
      client.onMessage((msg) => { frames.push(msg); });
      client.send({ type: "sync" });
      client.send({ type: "set", name: "providerOptions", value: { anthropic: { body: { output_config: { effort: "max" } } } }, id: "probe-set" });
      client.send({ type: "cmd", name: "providerOptions", id: "probe-cmd", args: [] });
      await settle();

      const thrown = (id: string) => frames.find((m): m is Extract<ServerMessage, { type: "throw" }> =>
        m.type === "throw" && m.id === id);
      expect(thrown("probe-set")?.error).toMatchObject({ code: "WC_BINDABLE_UNDECLARED_INPUT" });
      expect(thrown("probe-cmd")?.error).toMatchObject({ code: "WC_BINDABLE_UNDECLARED_COMMAND" });
      expect(core.providerOptions).toEqual({
        anthropic: { body: { output_config: { effort: "low" } }, headers: { "X-Server-Only": "s3cr3t-tag" } },
      });
      // サーバーが決めた値は、クライアントへ送るどのフレームにも載らない。
      expect(JSON.stringify(frames)).not.toContain("s3cr3t-tag");
      expect(JSON.stringify(frames.filter((m) => m.type === "sync"))).not.toContain("providerOptions");

      shell.dispose();
    });

    it("remote: クライアントの send は、サーバーの Core の providerOptions で送られる（クライアントが option に入れた分は使わない）", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const core = new AiCore();
      core.provider = "anthropic";
      core.providerOptions = { anthropic: { body: { output_config: { effort: "low" } } } };

      const { client, server } = createTransportPair();
      const shell = new RemoteShellProxy(core, server);
      const frames: ServerMessage[] = [];
      client.onMessage((msg) => { frames.push(msg); });
      client.send({ type: "sync" });
      client.send({
        type: "cmd", name: "send", id: "c1",
        args: ["Hi", {
          model: "claude-opus-5-5", stream: false, maxTokens: 100,
          providerOptions: { anthropic: { body: { output_config: { effort: "max" }, thinking: { type: "adaptive" } } } },
        }],
      });
      await settle();

      expect(frames.find((m) => m.type === "return" && m.id === "c1")).toMatchObject({ value: "ok" });
      expect(sent().body.output_config).toEqual({ effort: "low" });
      expect(sent().body).not.toHaveProperty("thinking");

      shell.dispose();
    });
  });
});

describe("<ai-agent>.providerOptions", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const sentBody = (n = 0): Record<string, any> =>
    JSON.parse(String((fetchSpy.mock.calls[n] as [string, RequestInit])[1].body));
  const sentHeaders = (n = 0): Record<string, string> =>
    (fetchSpy.mock.calls[n] as [string, RequestInit])[1].headers as Record<string, string>;

  function localElement(): Ai {
    const el = document.createElement("ai-agent") as Ai;
    el.setAttribute("provider", "anthropic");
    el.setAttribute("model", "claude-haiku-5-5");
    el.setAttribute("max-tokens", "100");
    el.stream = false;
    document.body.appendChild(el);
    return el;
  }

  describe("local mode", () => {
    it("要素のプロパティが、その要素の要求に入る", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const el = localElement();
      el.providerOptions = {
        anthropic: { body: { thinking: { type: "disabled" } }, headers: { "anthropic-beta": "b" } },
      };
      el.prompt = "Hi";

      await expect(el.send()).resolves.toBe("ok");

      expect(sentBody().thinking).toEqual({ type: "disabled" });
      expect(sentHeaders()["anthropic-beta"]).toBe("b");
    });

    it("null に戻すと、次の要求から入らない", async () => {
      fetchSpy.mockResolvedValue(anthropicAnswer("ok"));
      const el = localElement();
      el.providerOptions = { anthropic: { body: { thinking: { type: "disabled" } } } };
      el.prompt = "Hi";
      await el.send();
      el.providerOptions = null;
      await el.send();

      expect(sentBody(0).thinking).toEqual({ type: "disabled" });
      expect(sentBody(1)).not.toHaveProperty("thinking");
      expect(el.providerOptions).toBeNull();
    });

    it("代入の時点で検証し、凍結した写しを持つ", () => {
      const el = localElement();
      expect(el.providerOptions).toBeNull();
      expect(() => { el.providerOptions = { anthropic: { headers: { "x-api-key": "k" } } }; })
        .toThrow(/carries the provider's API key/);
      expect(() => { el.providerOptions = { anthropic: { thinking: {} } } as unknown as AiProviderOptions; })
        .toThrow(/providerOptions\.anthropic\.thinking is not a known key/);
      expect(el.providerOptions).toBeNull();

      const options = { anthropic: { body: { thinking: { type: "disabled" } } } };
      el.providerOptions = options;
      options.anthropic.body.thinking.type = "adaptive";
      expect(el.providerOptions).toEqual({ anthropic: { body: { thinking: { type: "disabled" } } } });
      expect(Object.isFrozen(el.providerOptions)).toBe(true);
    });

    it("属性ではなく、宣言した入力でもない（スクリプトから設定する）", () => {
      const el = localElement();
      el.setAttribute("provider-options", '{"anthropic":{"body":{"thinking":{"type":"disabled"}}}}');
      expect(el.providerOptions).toBeNull();
      expect((Ai.wcBindable.inputs ?? []).map((input) => input.name)).not.toContain("providerOptions");
      expect(Ai.wcBindable.properties.map((property) => property.name)).not.toContain("providerOptions");
    });
  });

  describe("remote mode", () => {
    function createTransportPair(): { client: ClientTransport; server: ServerTransport; clientSent: ClientMessage[] } {
      let clientHandler: ((msg: ServerMessage) => void) | null = null;
      let serverHandler: ((msg: ClientMessage) => void) | null = null;
      const clientSent: ClientMessage[] = [];
      const wire = <T>(msg: T): T => JSON.parse(JSON.stringify(msg));
      return {
        clientSent,
        client: {
          send: (msg) => {
            clientSent.push(wire(msg));
            if (serverHandler) Promise.resolve().then(() => serverHandler!(wire(msg)));
          },
          onMessage: (handler) => { clientHandler = handler; },
        },
        server: {
          send: (msg) => { if (clientHandler) Promise.resolve().then(() => clientHandler!(wire(msg))); },
          onMessage: (handler) => { serverHandler = handler; },
        },
      };
    }

    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };

    function remoteElement(): { el: Ai; core: AiCore; clientSent: ClientMessage[]; cleanup: () => void } {
      const core = new AiCore();
      const { client, server, clientSent } = createTransportPair();
      const shell = new RemoteShellProxy(core, server);
      const el = document.createElement("ai-agent") as Ai;
      (el as any)._connectRemote(client);
      el.setAttribute("provider", "anthropic");
      el.setAttribute("model", "claude-haiku-5-5");
      el.setAttribute("max-tokens", "100");
      el.stream = false;
      return { el, core, clientSent, cleanup: () => { shell.dispose(); el.remove(); } };
    }

    it("要素の値は送らない。サーバーの Core の値で要求が出る", async () => {
      fetchSpy.mockResolvedValueOnce(anthropicAnswer("ok"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { el, core, clientSent, cleanup } = remoteElement();
      core.providerOptions = { anthropic: { body: { output_config: { effort: "low" } } } };
      await settle();

      el.providerOptions = { anthropic: { body: { output_config: { effort: "max" }, thinking: { type: "adaptive" } } } };
      el.prompt = "Hi";
      await expect(el.send()).resolves.toBe("ok");

      // 電文のどこにも載らない。
      expect(JSON.stringify(clientSent)).not.toContain("providerOptions");
      expect(JSON.stringify(clientSent)).not.toContain("effort");
      expect(sentBody().output_config).toEqual({ effort: "low" });
      expect(sentBody()).not.toHaveProperty("thinking");
      // サーバーの値も変わらない。
      expect(core.providerOptions).toEqual({ anthropic: { body: { output_config: { effort: "low" } } } });
      expect(errorSpy).toHaveBeenCalledTimes(1);

      cleanup();
    });

    it("設定されていると、送られないことを console.error で 1 回だけ知らせる", async () => {
      fetchSpy.mockResolvedValue(anthropicAnswer("ok"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { el, cleanup } = remoteElement();
      await settle();
      el.prompt = "Hi";

      await el.send();
      expect(errorSpy).not.toHaveBeenCalled();

      el.providerOptions = { anthropic: { body: { thinking: { type: "adaptive" } } } };
      await el.send();
      await el.send();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [message] = errorSpy.mock.calls[0];
      expect(message).toContain("[@csbc-dev/ai-agent]");
      expect(message).toContain("`providerOptions` is set on a remote-mode <ai-agent>");
      expect(message).toContain("NOT sent");

      cleanup();
    });
  });
});
