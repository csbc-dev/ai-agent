import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { bind } from "@wc-bindable/core";
import { AiCore } from "../src/core/AiCore";
import { Ai } from "../src/components/Ai";
import { registerComponents } from "../src/registerComponents";

registerComponents();

// `finishReason` は、最後に完了した send() の答えが終わった理由を出力する
// （usage と同じ扱いの wcBindable property）。max_tokens で切れた応答はエラーに
// ならないので、messages を読まずに見分けるための口。

function jsonResponse(body: unknown, status = 200): Response {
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

const openAiAnswer = (content: string, finishReason?: string) => ({
  choices: [{ message: { content }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const openAiToolCall = () => ({
  choices: [{
    message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    finish_reason: "tool_calls",
  }],
});

const lookupTool = { name: "lookup", description: "look something up", parameters: { type: "object", properties: {} }, handler: () => "found" };

/** Every bindable event of `target`, in order, as [name, detail]. */
function recordEvents(target: EventTarget, declaration: { properties: { name: string; event: string }[] }): Array<[string, unknown]> {
  const events: Array<[string, unknown]> = [];
  for (const prop of declaration.properties) {
    target.addEventListener(prop.event, e => events.push([prop.name, (e as CustomEvent).detail]));
  }
  return events;
}

describe("AiCore.finishReason", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("wcBindable の出力として宣言されている", () => {
    expect(AiCore.wcBindable.properties).toContainEqual({ name: "finishReason", event: "ai-agent:finish-reason-changed" });
    // 入力でもコマンドでもない。
    expect(AiCore.wcBindable.inputs!.map(i => i.name)).not.toContain("finishReason");
  });

  it("max_tokens で切れた応答は、エラーにならず finishReason が length になる", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      id: "msg_1", type: "message", role: "assistant",
      content: [{ type: "text", text: "Here is the fo" }],
      stop_reason: "max_tokens",
      usage: { input_tokens: 54, output_tokens: 256 },
    }));
    const core = new AiCore();
    core.provider = "anthropic";

    const result = await core.send("A sign-up form, please.", { model: "claude-opus-5-5", maxTokens: 256, stream: false });

    expect(result).toBe("Here is the fo");
    expect(core.error).toBeNull();
    expect(core.finishReason).toBe("length");
    // 履歴の最後の要素と同じ値。
    expect(core.messages.at(-1)!.finishReason).toBe("length");
  });

  it("ストリーミングでも、ターンの終わりの値が入る", async () => {
    fetchSpy.mockResolvedValueOnce(streamResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Here is the fo" } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 256 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ]));
    const core = new AiCore();
    core.provider = "anthropic";

    await core.send("A sign-up form, please.", { model: "claude-opus-5-5", maxTokens: 256 });

    expect(core.finishReason).toBe("length");
  });

  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["content_filter", "safety"],
    ["something_new", "other"],
  ])("provider の値（%s）を正規化した値（%s）が入る", async (raw, normalized) => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("ok", raw)));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hi", { model: "gpt-4o", stream: false });

    expect(core.finishReason).toBe(normalized);
  });

  it("provider が理由を報告しなければ null のまま", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("ok")));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hi", { model: "gpt-4o", stream: false });

    expect(core.finishReason).toBeNull();
    expect(core.messages.at(-1)).not.toHaveProperty("finishReason");
  });

  it("イベントの順序: 開始時に null、答えの確定後・loading が false になる前に値", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("ok", "length")));
    const core = new AiCore();
    core.provider = "openai";
    const events = recordEvents(core, AiCore.wcBindable);

    await core.send("hi", { model: "gpt-4o", stream: false });

    const finish = events.filter(([name]) => name === "finishReason").map(([, detail]) => detail);
    expect(finish).toEqual([null, "length"]);

    const names = events.map(([name, detail]) => (name === "loading" || name === "finishReason" ? `${name}:${detail}` : name));
    const start = names.indexOf("finishReason:null");
    const end = names.indexOf("finishReason:length");
    expect(names.indexOf("loading:true")).toBeLessThan(start);
    // 答えの messages（最後の messages イベント）より後、loading:false より前。
    expect(names.lastIndexOf("messages")).toBeLessThan(end);
    expect(end).toBeLessThan(names.lastIndexOf("loading:false"));
  });

  it("loading が false になった時点で、finishReason は読める", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("ok", "length")));
    const core = new AiCore();
    core.provider = "openai";
    const seen: unknown[] = [];
    core.addEventListener("ai-agent:loading-changed", (e) => {
      if ((e as CustomEvent).detail === false) seen.push(core.finishReason);
    });

    await core.send("hi", { model: "gpt-4o", stream: false });

    expect(seen).toEqual(["length"]);
  });

  it("次の send() の開始時に null に戻る", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("first", "length")));
    const core = new AiCore();
    core.provider = "openai";
    await core.send("one", { model: "gpt-4o", stream: false });
    expect(core.finishReason).toBe("length");

    let resolveFetch!: (r: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    const pending = core.send("two", { model: "gpt-4o", stream: false });
    // 実行中は null。
    expect(core.finishReason).toBeNull();
    resolveFetch(jsonResponse(openAiAnswer("second", "stop")));
    await pending;

    expect(core.finishReason).toBe("stop");
  });

  it("tool の往復: 途中の tool_use は出さず、最後の答えの理由だけを出す", async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(openAiToolCall()))
      .mockResolvedValueOnce(jsonResponse(openAiAnswer("done", "stop")));
    const core = new AiCore();
    core.provider = "openai";
    const finish: unknown[] = [];
    core.addEventListener("ai-agent:finish-reason-changed", e => finish.push((e as CustomEvent).detail));

    const result = await core.send("hi", { model: "gpt-4o", stream: false, tools: [lookupTool] });

    expect(result).toBe("done");
    expect(finish).toEqual([null, "stop"]);
    expect(core.finishReason).toBe("stop");
    // 履歴には、途中のターンの tool_use が残る（従来どおり）。
    expect(core.messages.map(m => m.finishReason)).toEqual([undefined, "tool_use", undefined, "stop"]);
  });

  it("maxToolRoundtrips: 0 で provider が tool call を返した場合は、保存したメッセージと同じ値", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiToolCall()));
    const core = new AiCore();
    core.provider = "openai";

    await core.send("hi", { model: "gpt-4o", stream: false, tools: [lookupTool], maxToolRoundtrips: 0 });

    expect(core.finishReason).toBe("tool_use");
    expect(core.messages.at(-1)!.finishReason).toBe("tool_use");
  });

  describe("答えが出なかった send() では null", () => {
    async function answeredCore(): Promise<AiCore> {
      fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("first", "length")));
      const core = new AiCore();
      core.provider = "openai";
      await core.send("one", { model: "gpt-4o", stream: false });
      expect(core.finishReason).toBe("length");
      return core;
    }

    it("中断", async () => {
      const core = await answeredCore();
      fetchSpy.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        (init as RequestInit).signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      const pending = core.send("two", { model: "gpt-4o", stream: false });
      core.abort();

      await expect(pending).resolves.toBeNull();
      expect(core.finishReason).toBeNull();
      expect(core.error).toBeNull();
    });

    it("HTTP エラー", async () => {
      const core = await answeredCore();
      fetchSpy.mockResolvedValueOnce(jsonResponse({ error: "overloaded" }, 529));

      await expect(core.send("two", { model: "gpt-4o", stream: false })).resolves.toBeNull();
      expect(core.finishReason).toBeNull();
      expect(core.error).toMatchObject({ status: 529 });
    });

    it("ネットワークエラー", async () => {
      const core = await answeredCore();
      fetchSpy.mockRejectedValueOnce(new TypeError("Failed to fetch"));

      await expect(core.send("two", { model: "gpt-4o", stream: false })).resolves.toBeNull();
      expect(core.finishReason).toBeNull();
      expect(core.error).toMatchObject({ name: "TypeError" });
    });

    it("maxToolRoundtrips の超過", async () => {
      const core = await answeredCore();
      fetchSpy.mockResolvedValue(jsonResponse(openAiToolCall()));

      await expect(core.send("two", { model: "gpt-4o", stream: false, tools: [lookupTool], maxToolRoundtrips: 1 })).resolves.toBeNull();
      expect(core.finishReason).toBeNull();
      expect(core.error).toMatchObject({ name: "Error" });
    });
  });

  it("検証で拒否された send()（要求を始めない）は、前の値を変えない", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("first", "length")));
    const core = new AiCore();
    core.provider = "openai";
    await core.send("one", { model: "gpt-4o", stream: false });

    expect(() => core.send("two", { model: "" } as any)).toThrow();
    expect(core.finishReason).toBe("length");
  });

  it("target を渡した場合、イベントは target から出る", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("ok", "length")));
    const target = new EventTarget();
    const core = new AiCore(target);
    core.provider = "openai";
    const onTarget: unknown[] = [];
    const onCore: unknown[] = [];
    target.addEventListener("ai-agent:finish-reason-changed", e => onTarget.push((e as CustomEvent).detail));
    core.addEventListener("ai-agent:finish-reason-changed", e => onCore.push((e as CustomEvent).detail));

    await core.send("hi", { model: "gpt-4o", stream: false });

    expect(onTarget).toEqual([null, "length"]);
    expect(onCore).toEqual([]);
  });
});

describe("<ai-agent>.finishReason（local mode）", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    document.body.innerHTML = "";
  });

  it("要素の宣言にも含まれ、入力ではない", () => {
    expect(Ai.wcBindable.properties.map(p => p.name)).toContain("finishReason");
    expect(Ai.wcBindable.inputs!.map(i => i.name)).not.toContain("finishReason");
  });

  it("初期値は null で、答えが出ると値が入り、bind() にも届く", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(openAiAnswer("Here is the fo", "length")));
    const el = document.createElement("ai-agent") as Ai;
    el.setAttribute("provider", "openai");
    el.setAttribute("model", "gpt-4o");
    el.setAttribute("no-stream", "");
    document.body.appendChild(el);
    expect(el.finishReason).toBeNull();

    const bound: unknown[] = [];
    const unbind = bind(el, (name, value) => { if (name === "finishReason") bound.push(value); });
    const bubbled: unknown[] = [];
    document.body.addEventListener("ai-agent:finish-reason-changed", e => bubbled.push((e as CustomEvent).detail));

    el.prompt = "A sign-up form, please.";
    const result = await el.send();

    expect(result).toBe("Here is the fo");
    expect(el.error).toBeNull();
    expect(el.finishReason).toBe("length");
    // bind() は初期値（null）を配ってから、開始時の null と確定値を配る。
    expect(bound).toEqual([null, null, "length"]);
    expect(bubbled).toEqual([null, "length"]);
    unbind();
  });
});
