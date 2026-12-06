import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AiCore } from "../src/core/AiCore";
import { Ai } from "../src/components/Ai";
import { AnthropicProvider } from "../src/providers/AnthropicProvider";
import { OpenAiProvider } from "../src/providers/OpenAiProvider";
import { GoogleProvider } from "../src/providers/GoogleProvider";
import { registerComponents } from "../src/registerComponents";

registerComponents();

// api.anthropic.com は、ブラウザからの要求に
// `anthropic-dangerous-direct-browser-access: true` を求める（ないと CORS の
// preflight で止まる）。開発用の形（ページ上で、キーを持ち、公式の送信先へ直接
// 送る）のときだけ、このヘッダを足す。3 つの条件のどれかが欠けたら足さない。

const HEADER = "anthropic-dangerous-direct-browser-access";
const MESSAGES = [{ role: "user" as const, content: "hi" }];
const MODEL = "claude-opus-5-5";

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

const ANSWER = {
  id: "msg_1", type: "message", role: "assistant", model: MODEL,
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AnthropicProvider: ブラウザから直接送るときのヘッダ", () => {
  const provider = new AnthropicProvider();

  describe("ページ上（document がある）", () => {
    it("apiKey があり baseUrl がなければ、ヘッダを足す", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test" });
      expect(req.url).toBe("https://api.anthropic.com/v1/messages");
      expect(req.headers).toEqual({
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "sk-ant-test",
        [HEADER]: "true",
      });
    });

    it("baseUrl が空文字でも同じ（属性なしの <ai-agent> が渡す値）", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test", baseUrl: "" });
      expect(req.headers[HEADER]).toBe("true");
    });

    it("baseUrl に公式の送信先を明示した場合も足す", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test", baseUrl: "https://api.anthropic.com" });
      expect(req.headers[HEADER]).toBe("true");
    });

    it("公式の送信先の末尾にスラッシュがあっても足す", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test", baseUrl: "https://api.anthropic.com/" });
      expect(req.url).toBe("https://api.anthropic.com/v1/messages");
      expect(req.headers[HEADER]).toBe("true");
    });

    it("apiKey がなければ足さない", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL });
      expect(HEADER in req.headers).toBe(false);
    });

    it("apiKey が空文字なら足さない（属性なしの <ai-agent> が渡す値）", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "" });
      expect(HEADER in req.headers).toBe(false);
    });

    it.each([
      ["同じオリジンのプロキシ", "/api/anthropic"],
      ["別オリジンのプロキシ", "https://proxy.example.com"],
      ["公式のホストでもパスが付いたもの", "https://api.anthropic.com/prefix"],
      ["公式のホストでも http のもの", "http://api.anthropic.com"],
    ])("%s には足さない", (_label, baseUrl) => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test", baseUrl });
      expect(HEADER in req.headers).toBe(false);
      expect(req.headers["x-api-key"]).toBe("sk-ant-test");
    });
  });

  describe("ブラウザの外（document がない: サーバ上の AiCore）", () => {
    beforeEach(() => {
      vi.stubGlobal("document", undefined);
    });

    it("apiKey があり baseUrl がなくても足さない", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test" });
      expect(req.headers).toEqual({
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "sk-ant-test",
      });
    });

    it("公式の送信先を明示しても足さない", () => {
      const req = provider.buildRequest(MESSAGES, { model: MODEL, apiKey: "sk-ant-test", baseUrl: "https://api.anthropic.com" });
      expect(HEADER in req.headers).toBe(false);
    });
  });

  it("他の provider は、このヘッダを送らない", () => {
    const openai = new OpenAiProvider().buildRequest(MESSAGES, { model: "gpt-4o", apiKey: "sk-test" });
    const google = new GoogleProvider().buildRequest(MESSAGES, { model: "gemini-2.5-flash", apiKey: "g-test" });
    expect(HEADER in openai.headers).toBe(false);
    expect(HEADER in google.headers).toBe(false);
  });
});

describe("fetch に渡るヘッダ", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse(ANSWER));
  });

  afterEach(() => {
    // 先に document を戻す（この afterEach は、ファイル先頭の afterEach より前に走る）。
    vi.unstubAllGlobals();
    fetchSpy.mockRestore();
    document.body.innerHTML = "";
  });

  const sentHeaders = (): Record<string, string> => {
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    return init.headers as Record<string, string>;
  };

  it("AiCore: ページ上で apiKey を渡すと、ヘッダ付きで送る", async () => {
    const core = new AiCore();
    core.provider = "anthropic";
    await core.send("hi", { model: MODEL, stream: false, apiKey: "sk-ant-test" });
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.anthropic.com/v1/messages");
    expect(sentHeaders()[HEADER]).toBe("true");
  });

  it("AiCore: document がなければ、同じ呼び出しでもヘッダを送らない", async () => {
    vi.stubGlobal("document", undefined);
    const core = new AiCore();
    core.provider = "anthropic";
    await core.send("hi", { model: MODEL, stream: false, apiKey: "sk-ant-test" });
    expect(HEADER in sentHeaders()).toBe(false);
    expect(sentHeaders()["x-api-key"]).toBe("sk-ant-test");
  });

  it("<ai-agent>: api-key だけを書いた要素は、ヘッダ付きで送る", async () => {
    const el = document.createElement("ai-agent") as Ai;
    el.setAttribute("provider", "anthropic");
    el.setAttribute("model", MODEL);
    el.setAttribute("api-key", "sk-ant-test");
    el.setAttribute("no-stream", "");
    document.body.appendChild(el);
    el.prompt = "hi";
    expect(await el.send()).toBe("ok");
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.anthropic.com/v1/messages");
    expect(sentHeaders()[HEADER]).toBe("true");
    expect(sentHeaders()["x-api-key"]).toBe("sk-ant-test");
  });

  it("<ai-agent>: base-url がプロキシなら、api-key があってもヘッダを送らない", async () => {
    const el = document.createElement("ai-agent") as Ai;
    el.setAttribute("provider", "anthropic");
    el.setAttribute("model", MODEL);
    el.setAttribute("api-key", "sk-ant-test");
    el.setAttribute("base-url", "/api/anthropic");
    el.setAttribute("no-stream", "");
    document.body.appendChild(el);
    el.prompt = "hi";
    expect(await el.send()).toBe("ok");
    expect(String(fetchSpy.mock.calls[0][0])).toBe("/api/anthropic/v1/messages");
    expect(HEADER in sentHeaders()).toBe(false);
  });

  it("<ai-agent>: api-key のないプロキシ経由の要素は、ヘッダを送らない", async () => {
    const el = document.createElement("ai-agent") as Ai;
    el.setAttribute("provider", "anthropic");
    el.setAttribute("model", MODEL);
    el.setAttribute("base-url", "/api/anthropic");
    el.setAttribute("no-stream", "");
    document.body.appendChild(el);
    el.prompt = "hi";
    expect(await el.send()).toBe("ok");
    expect(sentHeaders()).toEqual({
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    });
  });
});
