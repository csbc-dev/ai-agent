import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { bind } from "@wc-bindable/core";
import type { ClientTransport, ServerTransport, ClientMessage, ServerMessage } from "@wc-bindable/remote";
import { RemoteShellProxy } from "@wc-bindable/remote";
import { Ai } from "../src/components/Ai";
import { AiCore } from "../src/core/AiCore";
import { registerComponents } from "../src/registerComponents";
import { registerAutoTrigger, unregisterAutoTrigger } from "../src/autoTrigger";

registerComponents();

// 要素の error の決まり（ローカルモード）:
//   el.error は、最後の ai-agent:error イベントが知らせた値と同じ。
// 要素自身のエラー（trigger やクリックが受けた send() の拒否、provider の拒否）と、
// Core のエラー（HTTP の失敗など）は、後から知らされたほうが el.error になる。
// あわせて、trigger の戻り方と、数の属性（temperature / max-tokens）の検証を固定する。

function answer(content: string): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: null,
    json: () => Promise.resolve({ choices: [{ message: { content } }] }),
    text: () => Promise.resolve(""),
  } as unknown as Response;
}

function httpError(status: number): Response {
  return {
    ok: false,
    status,
    statusText: "Error",
    headers: new Headers(),
    body: null,
    json: () => Promise.reject(new Error("unused")),
    text: () => Promise.resolve("failed"),
  } as unknown as Response;
}

function pendingUntilAborted(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    });
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function mount(attributes: Record<string, string> = {}): Ai {
  const el = document.createElement("ai-agent") as Ai;
  el.setAttribute("provider", "openai");
  el.setAttribute("model", "m");
  el.setAttribute("no-stream", "");
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  document.body.appendChild(el);
  return el;
}

/**
 * ai-agent:error が出るたびに、そのとき el.error が同じ値を返すかを記録する。
 * 束縛（bind）が受け取る値も併せて持つ。
 */
function watchError(el: Ai): { messages: (string | number | null)[]; mismatches: number; bound: () => unknown } {
  const describeError = (value: unknown): string | number | null => {
    if (value == null) return null;
    if (typeof value === "object" && "status" in value) return (value as { status: number }).status;
    return (value as { message: string }).message;
  };
  const watched = { messages: [] as (string | number | null)[], mismatches: 0, bound: () => bound };
  let bound: unknown = null;
  // 祖先の capture でも同じ値が読めること（Core が要素に直接 dispatch するので、
  // 要素側のリスナーの登録順には頼れない）。
  document.addEventListener("ai-agent:error", (e) => {
    if (e.target !== el) return;
    const detail = describeError((e as CustomEvent).detail);
    watched.messages.push(detail);
    if (describeError(el.error) !== detail) watched.mismatches++;
  }, { capture: true });
  bind(el, (name, value) => {
    if (name === "error") bound = value;
  });
  return watched;
}

describe("<ai-agent> の error（ローカルモード）", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    document.body.innerHTML = "";
  });

  describe("trigger が受けた send() の拒否", () => {
    it("空の prompt で trigger すると、el.error とイベントの両方に載る", async () => {
      const el = mount();
      const watched = watchError(el);

      el.trigger = true;
      await tick();

      expect(el.error).toBeInstanceOf(Error);
      expect((el.error as Error).message).toContain("prompt is required");
      expect(watched.messages).toEqual([expect.stringContaining("prompt is required")]);
      expect(watched.bound()).toBe(el.error);
      expect(el.trigger).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("その後に成功した送信で el.error は null に戻り、最後のイベントと食い違わない", async () => {
      fetchSpy.mockResolvedValue(answer("OK"));
      const el = mount();
      const watched = watchError(el);

      el.trigger = true;
      await tick();
      expect(el.error).not.toBeNull();

      el.prompt = "Hi";
      await expect(el.send()).resolves.toBe("OK");

      // 以前は、イベントは null を知らせるのに、el.error は「prompt is required.」のままだった。
      expect(el.error).toBeNull();
      expect(watched.bound()).toBeNull();
      expect(watched.messages.at(-1)).toBeNull();
      expect(watched.mismatches).toBe(0);

      await el.send();
      expect(el.error).toBeNull();
    });

    it("送信の開始を知らせる null のイベントの時点で、el.error はすでに null", async () => {
      fetchSpy.mockImplementationOnce(pendingUntilAborted);
      const el = mount();

      el.trigger = true;
      await tick();
      const atEvent: unknown[] = [];
      el.addEventListener("ai-agent:error", () => atEvent.push(el.error));

      el.prompt = "Hi";
      void el.send();

      expect(atEvent).toEqual([null]);
      el.abort();
    });

    it("2 回目の拒否も知らせる（1 回目のメッセージの陰に隠れない）", async () => {
      const el = mount();
      const watched = watchError(el);

      el.trigger = true;
      await tick();

      el.prompt = "Hi";
      el.removeAttribute("model");
      el.trigger = true;
      await tick();

      expect(watched.messages).toEqual([
        expect.stringContaining("prompt is required"),
        expect.stringContaining("model is required"),
      ]);
      expect((el.error as Error).message).toContain("model is required");
      expect(watched.mismatches).toBe(0);
    });

    it("HTTP エラーの表示中でも、trigger の拒否を知らせる", async () => {
      fetchSpy.mockResolvedValueOnce(httpError(500));
      fetchSpy.mockResolvedValueOnce(answer("OK"));
      const el = mount();
      const watched = watchError(el);

      el.prompt = "Hi";
      await el.send();
      expect(el.error).toMatchObject({ status: 500 });

      el.prompt = "";
      el.trigger = true;
      await tick();

      expect((el.error as Error).message).toContain("prompt is required");
      expect(watched.messages.at(-1)).toEqual(expect.stringContaining("prompt is required"));

      el.prompt = "Hi";
      await el.send();
      expect(el.error).toBeNull();
      expect(watched.mismatches).toBe(0);
    });

    it("送信中に trigger の拒否が出て、その後で進行中の送信が失敗したら、後の失敗が el.error になる", async () => {
      let respond!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve; }));
      const el = mount();
      const watched = watchError(el);

      el.prompt = "Hi";
      const first = el.send();

      // model を消して trigger: 検証で弾かれるので、進行中の送信は中断されない。
      el.removeAttribute("model");
      el.trigger = true;
      await tick();
      expect((el.error as Error).message).toContain("model is required");
      expect(el.loading).toBe(true);

      respond(httpError(503));
      await first;

      expect(el.error).toMatchObject({ status: 503 });
      expect(watched.messages.at(-1)).toBe(503);
      expect(watched.mismatches).toBe(0);
    });

    it("表示中の provider の拒否を、trigger がもう一度知らせることはない", async () => {
      const el = mount();
      const watched = watchError(el);

      el.setAttribute("provider", "bogus");
      expect(watched.messages).toHaveLength(1);
      const providerError = el.error;

      el.prompt = "Hi";
      el.trigger = true;
      await tick();

      expect(watched.messages).toHaveLength(1);
      expect(el.error).toBe(providerError);
    });

    it("provider を直すと、表示中の拒否は消える", async () => {
      const el = mount();
      const watched = watchError(el);

      el.setAttribute("provider", "bogus");
      el.setAttribute("provider", "openai");

      expect(el.error).toBeNull();
      expect(watched.messages).toEqual([expect.stringContaining("Unknown provider"), null]);
      expect(watched.mismatches).toBe(0);
    });
  });

  describe("trigger の戻り方", () => {
    it("続けて 2 回 true を書いたら、2 回目の send() が終わるまで true のまま", async () => {
      let respond!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(pendingUntilAborted);
      fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve; }));
      const el = mount();
      const events: [boolean, boolean][] = [];
      el.addEventListener("ai-agent:trigger-changed", (e) => {
        events.push([(e as CustomEvent).detail, el.loading]);
      });

      el.prompt = "P";
      el.trigger = true;
      el.trigger = true;
      await tick();

      // 1 回目（中断）は決着したが、2 回目は応答待ち。
      expect(el.loading).toBe(true);
      expect(el.trigger).toBe(true);

      respond(answer("OK"));
      await tick();

      expect(el.trigger).toBe(false);
      // 以前は、2 回目の送信中に false が出ていた。
      expect(events).toEqual([[true, false], [true, true], [false, false]]);
      // 2 回目の要求に、中断した 1 回目の発言は入らない。
      const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
      expect(body.messages).toEqual([{ role: "user", content: "P" }]);
    });

    it("送信中に false を書いても何も起きない（止めるのは abort()）", async () => {
      let respond!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve; }));
      const el = mount();

      el.prompt = "P";
      el.trigger = true;
      el.trigger = false;

      expect(el.trigger).toBe(true);
      expect(el.loading).toBe(true);

      respond(answer("OK"));
      await tick();
      expect(el.trigger).toBe(false);
      expect(el.content).toBe("OK");
    });
  });

  describe("data-aitarget のクリックが受けた send() の拒否", () => {
    beforeEach(() => {
      unregisterAutoTrigger();
      registerAutoTrigger();
    });

    afterEach(() => {
      unregisterAutoTrigger();
    });

    function button(target: string): HTMLButtonElement {
      const el = document.createElement("button");
      el.setAttribute("data-aitarget", target);
      document.body.appendChild(el);
      return el;
    }

    it("trigger と同じく、el.error とイベントの両方に載る", async () => {
      const el = mount({ id: "chat" });
      const watched = watchError(el);

      button("chat").click();
      await tick();

      // 以前は、イベントは出るのに el.error は null のままだった。
      expect((el.error as Error).message).toContain("prompt is required");
      expect(watched.messages).toEqual([expect.stringContaining("prompt is required")]);
      expect(watched.mismatches).toBe(0);
    });

    it("押すたびに知らせ、成功した送信で消える", async () => {
      fetchSpy.mockResolvedValue(answer("OK"));
      const el = mount({ id: "chat" });
      const watched = watchError(el);
      const send = button("chat");

      send.click();
      await tick();
      send.click();
      await tick();
      expect(watched.messages).toHaveLength(2);

      el.prompt = "Hi";
      send.click();
      await tick();

      expect(el.error).toBeNull();
      expect(el.content).toBe("OK");
      expect(watched.mismatches).toBe(0);
    });

    it("要素が報告の口を持たない（このパッケージの別の版のクラス）ときは、イベントだけを出す", async () => {
      const el = mount({ id: "chat" });
      (el as unknown as { _reportSendRejection: unknown })._reportSendRejection = undefined;
      const details: unknown[] = [];
      el.addEventListener("ai-agent:error", (e) => details.push((e as CustomEvent).detail));

      button("chat").click();
      await tick();

      expect(details).toHaveLength(1);
      expect((details[0] as Error).message).toContain("prompt is required");
    });
  });

  describe("数の属性（temperature / max-tokens）", () => {
    it.each([
      ["temperature", "abc", /temperature must be a finite number, got NaN/],
      ["temperature", "NaN", /temperature must be a finite number, got NaN/],
      ["temperature", "Infinity", /temperature must be a finite number, got Infinity/],
      ["temperature", "0,7", /temperature must be a finite number, got NaN/],
      ["max-tokens", "abc", /maxTokens must be a positive integer, got NaN/],
      ["max-tokens", "10px", /maxTokens must be a positive integer, got NaN/],
      ["max-tokens", "1.5", /maxTokens must be a positive integer, got 1\.5/],
      ["max-tokens", "0", /maxTokens must be a positive integer, got 0/],
      ["max-tokens", "-1", /maxTokens must be a positive integer, got -1/],
    ])("%s=\"%s\" は send() が拒否し、要求を出さない", async (attribute, value, message) => {
      const el = mount({ [attribute]: value });
      el.prompt = "Hi";

      await expect(el.send()).rejects.toThrow(message);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(el.messages).toEqual([]);
      expect(el.error).toBeNull();
    });

    it.each([
      ["temperature", ""],
      ["temperature", "   "],
      ["max-tokens", ""],
      ["max-tokens", "   "],
    ])("%s=\"%s\"（空）は省略と同じで、その項目なしで送る", async (attribute, value) => {
      fetchSpy.mockResolvedValueOnce(answer("OK"));
      const el = mount({ [attribute]: value });
      el.prompt = "Hi";

      await expect(el.send()).resolves.toBe("OK");

      const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("max_tokens");
    });

    it("数として読める値は、その数で送る", async () => {
      fetchSpy.mockResolvedValueOnce(answer("OK"));
      const el = mount({ temperature: " 0.2 ", "max-tokens": "256" });
      el.prompt = "Hi";

      await el.send();

      const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
      expect(body.temperature).toBe(0.2);
      expect(body.max_tokens).toBe(256);
    });

    it("プロパティに null / undefined を書くと属性が消える（\"null\" という属性にならない）", () => {
      const el = mount({ temperature: "0.5", "max-tokens": "100" });

      (el as { temperature: number | null | undefined }).temperature = null;
      (el as { maxTokens: number | null | undefined }).maxTokens = null;
      expect(el.hasAttribute("temperature")).toBe(false);
      expect(el.hasAttribute("max-tokens")).toBe(false);
      expect(el.temperature).toBeUndefined();
      expect(el.maxTokens).toBeUndefined();

      el.temperature = 0.5;
      el.temperature = undefined;
      expect(el.hasAttribute("temperature")).toBe(false);
    });

    it("プロパティに NaN を書いた場合も、send() が拒否する", async () => {
      const el = mount();
      el.prompt = "Hi";
      el.temperature = Number.NaN;

      await expect(el.send()).rejects.toThrow(/temperature must be a finite number/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("trigger 経由なら、拒否は el.error に載る", async () => {
      const el = mount({ temperature: "abc" });
      el.prompt = "Hi";

      el.trigger = true;
      await tick();

      expect((el.error as Error).message).toMatch(/temperature must be a finite number/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

describe("<ai-agent> の数の属性（リモートモード）", () => {
  function createTransportPair(): { client: ClientTransport; server: ServerTransport; sent: ClientMessage[] } {
    let clientHandler: ((msg: ServerMessage) => void) | null = null;
    let serverHandler: ((msg: ClientMessage) => void) | null = null;
    const sent: ClientMessage[] = [];
    return {
      sent,
      client: {
        send: (msg) => {
          sent.push(msg);
          void Promise.resolve().then(() => serverHandler?.(msg));
        },
        onMessage: (handler) => { clientHandler = handler; },
      },
      server: {
        send: (msg) => { void Promise.resolve().then(() => clientHandler?.(msg)); },
        onMessage: (handler) => { serverHandler = handler; },
      },
    };
  }

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each([
    ["temperature", "abc", /temperature must be a finite number, got NaN/],
    ["max-tokens", "10px", /maxTokens must be a positive integer, got NaN/],
  ])("%s=\"%s\" はローカルモードと同じメッセージで拒否し、send コマンドを送らない", async (attribute, value, message) => {
    const core = new AiCore();
    core.provider = "openai";
    const { client, server, sent } = createTransportPair();
    const shell = new RemoteShellProxy(core, server);
    const el = document.createElement("ai-agent") as Ai;
    (el as unknown as { _connectRemote(transport: ClientTransport): void })._connectRemote(client);
    await tick();

    el.setAttribute("model", "m");
    el.setAttribute(attribute, value);
    el.prompt = "Hi";

    await expect(el.send()).rejects.toThrow(message);
    await tick();

    expect(sent.some((msg) => msg.type === "cmd" && (msg as { name?: string }).name === "send")).toBe(false);
    shell.dispose();
  });
});
