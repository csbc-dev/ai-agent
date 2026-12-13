import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AiCore } from "../src/core/AiCore";
import type { AiMessage, IAiProvider } from "../src/types";

// 送信中に、もう一度 send() / abort() / messages の代入 / provider の変更が来たときの決まり。
// どれも「進行中の send() が足した発言を、いつ、誰が片付けるか」の話で、
// 履歴の最終形だけでなく、プロバイダーへ出た要求の本文を見て確かめる。

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: null,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

const answer = (content: string) => jsonResponse({ choices: [{ message: { content } }] });

const toolCallAnswer = (id: string, name: string, args = "{}") => jsonResponse({
  choices: [{
    message: { content: "", tool_calls: [{ id, type: "function", function: { name, arguments: args } }] },
    finish_reason: "tool_calls",
  }],
});

/** 中断されるまで決着しない fetch（本物の fetch と同じく AbortError で reject する）。 */
function pendingUntilAborted(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    });
  });
}

/** n 回目（0 始まり）の要求の本文に入った messages。 */
function sentMessages(fetchSpy: ReturnType<typeof vi.spyOn>, n: number): AiMessage[] {
  const init = fetchSpy.mock.calls[n][1] as RequestInit;
  return JSON.parse(init.body as string).messages;
}

/** マイクロタスクだけを進めて条件を待つ（タイマーや描画フレームは進めない）。 */
async function untilMicrotasks(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !condition(); i++) await Promise.resolve();
  if (!condition()) throw new Error("condition was not reached on the microtask queue");
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 決着しない send() でテストが止まらないようにする。 */
function settled<T>(promise: Promise<T>): Promise<T | "pending"> {
  return Promise.race([promise, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 200))]);
}

describe("送信中の send() / abort() / 代入", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  describe("新しい send() の要求には、中断した send() の発言が入らない", () => {
    it("応答待ちの間に send() し直す", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);
      fetchSpy.mockResolvedValueOnce(answer("Second answer"));

      const core = new AiCore();
      core.provider = "openai";

      const first = core.send("First", { model: "m", stream: false });
      const second = core.send("Second", { model: "m", stream: false });

      await expect(first).resolves.toBeNull();
      await expect(second).resolves.toBe("Second answer");

      expect(sentMessages(fetchSpy, 1)).toEqual([{ role: "user", content: "Second" }]);
      expect(core.messages).toEqual([
        { role: "user", content: "Second" },
        { role: "assistant", content: "Second answer" },
      ]);
    });

    it("同じ prompt を続けて 2 回送っても（ボタンの二度押し）、要求の発言は 1 つ", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);
      fetchSpy.mockResolvedValueOnce(answer("OK"));

      const core = new AiCore();
      core.provider = "openai";
      core.messages = [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
      ];

      void core.send("P", { model: "m", stream: false });
      await core.send("P", { model: "m", stream: false });

      expect(sentMessages(fetchSpy, 1)).toEqual([
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: "P" },
      ]);
    });

    it("abort() の直後、同じタスクで send() する", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);
      fetchSpy.mockResolvedValueOnce(answer("OK"));

      const core = new AiCore();
      core.provider = "openai";

      void core.send("First", { model: "m", stream: false });
      core.abort();
      await core.send("Second", { model: "m", stream: false });

      expect(sentMessages(fetchSpy, 1)).toEqual([{ role: "user", content: "Second" }]);
    });

    it("ツールのハンドラーの実行中に send() し直しても、答えのないツール呼び出しが入らない", async () => {
      fetchSpy.mockResolvedValueOnce(toolCallAnswer("call_1", "lookup"));
      fetchSpy.mockResolvedValueOnce(answer("B answer"));

      let release!: (value: unknown) => void;
      const handler = vi.fn(() => new Promise((resolve) => { release = resolve; }));
      const core = new AiCore();
      core.provider = "openai";
      const completed: unknown[] = [];
      core.addEventListener("ai-agent:tool-call-completed", (e) => completed.push((e as CustomEvent).detail));

      const tools = [{ name: "lookup", description: "", parameters: {}, handler }];
      const first = core.send("A", { model: "m", stream: false, tools });
      await untilMicrotasks(() => handler.mock.calls.length === 1);

      const second = core.send("B", { model: "m", stream: false });

      await expect(first).resolves.toBeNull();
      await expect(second).resolves.toBe("B answer");
      // 2 番目の要求は B の要求。A のツール呼び出し（答えなし）を含む要求は、
      // プロバイダーに 400 で拒否される形だった。
      expect(sentMessages(fetchSpy, 1)).toEqual([{ role: "user", content: "B" }]);

      // 中断の後で返ったハンドラー: completed は出るが、結果は履歴に入らない。
      release("late result");
      await tick();
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ toolCall: { id: "call_1" }, result: "late result" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(core.messages).toEqual([
        { role: "user", content: "B" },
        { role: "assistant", content: "B answer" },
      ]);
    });
  });

  describe("abort()", () => {
    it("戻った時点で messages は巻き戻っていて、messages-changed もその内容を知らせる", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);

      const core = new AiCore();
      core.provider = "openai";
      const histories: AiMessage[][] = [];
      core.addEventListener("ai-agent:messages-changed", (e) => histories.push((e as CustomEvent).detail));

      const promise = core.send("First", { model: "m", stream: false });
      expect(core.messages).toEqual([{ role: "user", content: "First" }]);

      core.abort();

      expect(core.messages).toEqual([]);
      expect(histories.at(-1)).toEqual([]);
      await expect(promise).resolves.toBeNull();
      expect(core.loading).toBe(false);
      expect(core.error).toBeNull();
    });

    it("返らないハンドラーの実行中でも、send() はハンドラーを待たずに null で決着する", async () => {
      fetchSpy.mockResolvedValueOnce(toolCallAnswer("call_1", "never"));
      fetchSpy.mockResolvedValueOnce(answer("next answer"));

      const handler = vi.fn(() => new Promise(() => {}));
      const core = new AiCore();
      core.provider = "openai";

      const tools = [{ name: "never", description: "", parameters: {}, handler }];
      const promise = core.send("A", { model: "m", stream: false, tools });
      await untilMicrotasks(() => handler.mock.calls.length === 1);

      core.abort();

      await expect(settled(promise)).resolves.toBeNull();
      expect(core.loading).toBe(false);
      expect(core.streaming).toBe(false);
      expect(core.error).toBeNull();
      expect(core.messages).toEqual([]);

      // 次の送信に、答えのないツール呼び出しが残らない（残ると、以後の要求がすべて 400 になる）。
      await expect(core.send("next", { model: "m", stream: false })).resolves.toBe("next answer");
      expect(sentMessages(fetchSpy, 1)).toEqual([{ role: "user", content: "next" }]);
    });

    it("時間のかかるハンドラーの完了を待たない", async () => {
      fetchSpy.mockResolvedValueOnce(toolCallAnswer("call_1", "slow"));

      const handler = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve("done"), 300)));
      const core = new AiCore();
      core.provider = "openai";

      const tools = [{ name: "slow", description: "", parameters: {}, handler }];
      const promise = core.send("A", { model: "m", stream: false, tools });
      await untilMicrotasks(() => handler.mock.calls.length === 1);

      const abortedAt = Date.now();
      core.abort();
      await promise;

      expect(Date.now() - abortedAt).toBeLessThan(150);
    });

    it("HTTP エラーの本文を読んでいる間の abort() は中断として扱い、error を立てない", async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        headers: new Headers(),
        body: null,
        json: () => Promise.reject(new Error("unused")),
        // 本文が届ききらない。
        text: () => new Promise<string>(() => {}),
      } as unknown as Response);

      const core = new AiCore();
      core.provider = "openai";
      const errors: unknown[] = [];
      core.addEventListener("ai-agent:error", (e) => errors.push((e as CustomEvent).detail));

      const promise = core.send("Hi", { model: "m", stream: false });
      await tick();
      core.abort();

      await expect(settled(promise)).resolves.toBeNull();
      expect(core.error).toBeNull();
      expect(errors).toEqual([null]);
      expect(core.messages).toEqual([]);
      expect(core.loading).toBe(false);
    });

    it("応答を読み終えた直後の abort() でも、send() は null で決着し、履歴に何も足さない", async () => {
      let resolveJson!: (value: unknown) => void;
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "Content-Type": "application/json" }),
        body: null,
        json: () => new Promise((resolve) => { resolveJson = resolve; }),
        text: () => Promise.resolve(""),
      } as unknown as Response);

      const core = new AiCore();
      core.provider = "openai";

      const promise = core.send("Hi", { model: "m", stream: false });
      await untilMicrotasks(() => resolveJson !== undefined);

      // 本文は届いたが、send() の続きが走る前に中断が来る。
      resolveJson({ choices: [{ message: { content: "too late" } }] });
      core.abort();

      await expect(promise).resolves.toBeNull();
      // abort() が user の発言を片付けた後に assistant だけが足されると、[assistant] が残る。
      expect(core.messages).toEqual([]);
      expect(core.content).toBe("");
      expect(core.finishReason).toBeNull();
    });

    it("signal を見ない fetch でも、abort() で決着する", async () => {
      fetchSpy.mockImplementationOnce(() => new Promise<Response>(() => {}));

      const core = new AiCore();
      core.provider = "openai";

      const promise = core.send("Hi", { model: "m", stream: false });
      core.abort();

      await expect(settled(promise)).resolves.toBeNull();
      expect(core.loading).toBe(false);
      expect(core.messages).toEqual([]);
    });

    it("signal に従わないストリームでも、abort() で読み取りが終わる", async () => {
      const cancel = vi.fn();
      const encoder = new TextEncoder();
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
            // 以後、何も来ない。閉じもしない。
          },
          cancel,
        }),
        json: () => Promise.reject(new Error("streaming")),
        text: () => Promise.reject(new Error("streaming")),
      } as unknown as Response);

      const core = new AiCore();
      core.provider = "openai";

      const promise = core.send("Hi", { model: "m" });
      await untilMicrotasks(() => core.content === "partial");
      core.abort();

      await expect(settled(promise)).resolves.toBeNull();
      expect(core.streaming).toBe(false);
      expect(core.loading).toBe(false);
      expect(core.messages).toEqual([]);
      expect(cancel).toHaveBeenCalled();
    });

    it("ストリームの途中で中断すると、最後の content-changed はプロパティと同じ文になる", async () => {
      const encoder = new TextEncoder();
      fetchSpy.mockImplementationOnce((_url, init) => Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"abc"}}]}\n\n'));
            (init as RequestInit).signal?.addEventListener("abort", () => {
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            });
          },
        }),
        json: () => Promise.reject(new Error("streaming")),
        text: () => Promise.reject(new Error("streaming")),
      } as unknown as Response));

      const core = new AiCore();
      core.provider = "openai";
      const contents: string[] = [];
      core.addEventListener("ai-agent:content-changed", (e) => contents.push((e as CustomEvent).detail));

      const promise = core.send("Hi", { model: "m" });
      // 差分は届いたが、描画フレーム（content-changed の flush）はまだ来ていない。
      await untilMicrotasks(() => core.content === "abc");
      expect(contents.at(-1)).toBe("");

      core.abort();
      await promise;

      expect(core.content).toBe("abc");
      expect(contents.at(-1)).toBe("abc");
    });
  });

  describe("送信中の messages の代入は、進行中の send() を中断する", () => {
    it("履歴を空にすると send() は null で決着し、応答は足されない", async () => {
      let signal: AbortSignal | undefined;
      fetchSpy.mockImplementationOnce((url, init) => {
        signal = (init as RequestInit).signal ?? undefined;
        return pendingUntilAborted(url, init);
      });

      const core = new AiCore();
      core.provider = "openai";
      core.messages = [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
      ];

      const promise = core.send("Hi", { model: "m", stream: false });
      core.messages = [];

      expect(signal?.aborted).toBe(true);
      await expect(promise).resolves.toBeNull();
      // 中断しなければ、応答だけが新しい履歴に足されて [assistant] になる。
      expect(core.messages).toEqual([]);
      expect(core.loading).toBe(false);
      expect(core.error).toBeNull();
    });

    it("ツールのハンドラーの実行中に代入しても、ツールの結果だけの要求は出ない", async () => {
      fetchSpy.mockResolvedValueOnce(toolCallAnswer("call_1", "lookup"));

      let release!: (value: unknown) => void;
      const handler = vi.fn(() => new Promise((resolve) => { release = resolve; }));
      const core = new AiCore();
      core.provider = "openai";

      const tools = [{ name: "lookup", description: "", parameters: {}, handler }];
      const promise = core.send("A", { model: "m", stream: false, tools });
      await untilMicrotasks(() => handler.mock.calls.length === 1);

      core.messages = [];
      release("r");

      await expect(promise).resolves.toBeNull();
      await tick();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(core.messages).toEqual([]);
    });

    it("代入した値がそのまま履歴になる（送信中に読んだ履歴を書き戻すと、送信中の発言も含まれる）", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);

      const core = new AiCore();
      core.provider = "openai";

      const promise = core.send("q1", { model: "m", stream: false });
      // 束縛が、受け取った履歴をそのまま書き戻した場合。
      core.messages = core.messages;

      await expect(promise).resolves.toBeNull();
      expect(core.messages).toEqual([{ role: "user", content: "q1" }]);
      expect(core.loading).toBe(false);
      expect(core.error).toBeNull();
    });

    it("拒否された代入は何も中断しない", async () => {
      fetchSpy.mockResolvedValueOnce(answer("OK"));

      const core = new AiCore();
      core.provider = "openai";

      const promise = core.send("Hi", { model: "m", stream: false });
      expect(() => { core.messages = [{ role: "bogus", content: "x" } as unknown as AiMessage]; }).toThrow();

      await expect(promise).resolves.toBe("OK");
      expect(core.messages).toEqual([
        { role: "user", content: "Hi" },
        { role: "assistant", content: "OK" },
      ]);
    });

    it("送信していないときの代入は、次の send() に影響しない", async () => {
      fetchSpy.mockResolvedValueOnce(answer("OK"));

      const core = new AiCore();
      core.provider = "openai";
      core.messages = [{ role: "user", content: "restored" }, { role: "assistant", content: "restored answer" }];

      await expect(core.send("Hi", { model: "m", stream: false })).resolves.toBe("OK");
      expect(core.messages).toHaveLength(4);
    });
  });

  describe("送信中に provider / providerOptions を替えても、進行中の send() は始めたときの設定で読み切る", () => {
    function customProvider(name: string, read: (data: any) => string): IAiProvider {
      return {
        name,
        buildRequest: () => ({ url: `https://example.test/${name}`, headers: {}, body: "{}" }),
        parseResponse: (data) => ({ content: read(data) }),
        parseStreamChunk: (_event, data) => (
          data === "[DONE]" ? { done: true } : { delta: `${name}:${data}`, done: false }
        ),
      };
    }

    it("応答待ちの間に provider を替える", async () => {
      let respond!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve; }));

      const core = new AiCore();
      core.provider = customProvider("a", (data) => data.a);

      const promise = core.send("Hi", { model: "m", stream: false });
      core.provider = customProvider("b", (data) => data.b ?? "");
      respond(jsonResponse({ a: "read by a" }));

      // 新しい provider の規則で読むと、空の応答が成功として履歴に入っていた。
      await expect(promise).resolves.toBe("read by a");
    });

    it("ストリームの途中で provider を替える", async () => {
      const encoder = new TextEncoder();
      let push!: (text: string) => void;
      let close!: () => void;
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            push = (text) => controller.enqueue(encoder.encode(text));
            close = () => controller.close();
          },
        }),
        json: () => Promise.reject(new Error("streaming")),
        text: () => Promise.reject(new Error("streaming")),
      } as unknown as Response);

      const core = new AiCore();
      core.provider = customProvider("a", () => "");

      const promise = core.send("Hi", { model: "m" });
      await untilMicrotasks(() => push !== undefined);
      push("data: 1\n\n");
      await untilMicrotasks(() => core.content === "a:1");

      core.provider = customProvider("b", () => "");
      push("data: 2\n\ndata: [DONE]\n\n");
      close();

      await expect(promise).resolves.toBe("a:1a:2");
    });

    it("ツールのループの途中で providerOptions を替えても、2 往復目の要求は同じ追加フィールドを持つ", async () => {
      fetchSpy.mockResolvedValueOnce(toolCallAnswer("call_1", "lookup"));
      fetchSpy.mockResolvedValueOnce(answer("done"));

      const core = new AiCore();
      core.provider = "openai";
      core.providerOptions = { openai: { body: { reasoning_effort: "high" } } };

      const handler = vi.fn(() => {
        core.providerOptions = { openai: { body: { reasoning_effort: "low" } } };
        return "r";
      });
      const tools = [{ name: "lookup", description: "", parameters: {}, handler }];
      await expect(core.send("A", { model: "m", stream: false, tools })).resolves.toBe("done");

      const efforts = fetchSpy.mock.calls.map((call) => JSON.parse((call[1] as RequestInit).body as string).reasoning_effort);
      expect(efforts).toEqual(["high", "high"]);

      // 次の send() からは新しい値。
      fetchSpy.mockResolvedValueOnce(answer("again"));
      await core.send("B", { model: "m", stream: false });
      expect(JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string).reasoning_effort).toBe("low");
    });
  });
});
