import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Ai } from "../src/components/Ai";
import { registerComponents } from "../src/registerComponents";

registerComponents();

// <ai-message kind="user|assistant"> の子からの種まき（few-shot）の決まり:
//   - 1 つの要素につき多くて 1 回。
//   - el.messages への代入があれば（[] でも、接続の前でも後でも）種まきはしない。
//   - 最初の send() が受け付けられたら、それ以降は種まきしない。
//   - 子がまだ無かったとき（定義が先にあって、パーサーが子を足す前に接続した）は、
//     文書の読み込み完了時か、最初の send() の直前に種まきする。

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

const microtask = () => new Promise((resolve) => queueMicrotask(() => resolve(null)));

function agent(): Ai {
  const el = document.createElement("ai-agent") as Ai;
  el.setAttribute("provider", "openai");
  el.setAttribute("model", "m");
  el.setAttribute("no-stream", "");
  return el;
}

function example(kind: string, text: string): HTMLElement {
  const el = document.createElement("ai-message");
  el.setAttribute("kind", kind);
  el.textContent = text;
  return el;
}

function withExamples(el: Ai): Ai {
  el.append(example("user", "2+2?"), example("assistant", "4."));
  return el;
}

const SEED = [
  { role: "user", content: "2+2?" },
  { role: "assistant", content: "4." },
];

describe("<ai-message> からの few-shot の種まき", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const requestMessages = (call = 0) =>
    JSON.parse((fetchSpy.mock.calls[call][1] as RequestInit).body as string).messages;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    document.body.innerHTML = "";
  });

  describe("種まきの前に send() が来る", () => {
    it("要素を挿入した同じタスクで send() しても、few-shot が要求に入る", async () => {
      fetchSpy.mockResolvedValueOnce(answer("6."));
      const el = withExamples(agent());
      document.body.appendChild(el);

      // 接続時のマイクロタスクより前。以前は、few-shot なしで送り、以後も種まきされなかった。
      el.prompt = "3+3?";
      const sent = el.send();

      await expect(sent).resolves.toBe("6.");
      expect(requestMessages()).toEqual([...SEED, { role: "user", content: "3+3?" }]);
      expect(el.messages).toEqual([
        ...SEED,
        { role: "user", content: "3+3?" },
        { role: "assistant", content: "6." },
      ]);
    });

    it("そのあとのマイクロタスクが、会話の上にもう一度種まきすることはない", async () => {
      fetchSpy.mockResolvedValueOnce(answer("6."));
      const el = withExamples(agent());
      document.body.appendChild(el);
      el.prompt = "3+3?";
      const sent = el.send();
      await microtask();

      expect(el.messages).toEqual([...SEED, { role: "user", content: "3+3?" }]);
      await sent;
    });
  });

  describe("接続の時点で子がまだ無い（定義が先にあり、パーサーが後から子を足す）", () => {
    it("最初の send() の直前に種まきする", async () => {
      fetchSpy.mockResolvedValueOnce(answer("6."));
      const el = agent();
      document.body.appendChild(el);
      await microtask();
      expect(el.messages).toEqual([]);

      // パーサーが子を足す。以前は、もう種まきの機会が無かった。
      withExamples(el);
      el.prompt = "3+3?";
      await el.send();

      expect(requestMessages()).toEqual([...SEED, { role: "user", content: "3+3?" }]);
    });

    it("文書がまだ読み込み中なら、読み込み完了（DOMContentLoaded）で種まきする", async () => {
      const readyState = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
      const el = agent();
      document.body.appendChild(el);
      await microtask();
      readyState.mockRestore();

      withExamples(el);
      expect(el.messages).toEqual([]);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      expect(el.messages).toEqual(SEED);
    });

    it("読み込み完了の前に代入や send() があれば、読み込み完了では種まきしない", async () => {
      const readyState = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
      const el = agent();
      document.body.appendChild(el);
      await microtask();
      readyState.mockRestore();

      el.messages = [{ role: "user", content: "assigned" }];
      withExamples(el);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      expect(el.messages).toEqual([{ role: "user", content: "assigned" }]);
    });

    it("拒否された send()（空の prompt）は種まきの機会を使わない", async () => {
      fetchSpy.mockResolvedValueOnce(answer("6."));
      const el = agent();
      document.body.appendChild(el);
      await microtask();

      await expect(el.send()).rejects.toThrow(/prompt is required/);

      withExamples(el);
      el.prompt = "3+3?";
      await el.send();

      expect(requestMessages()).toEqual([...SEED, { role: "user", content: "3+3?" }]);
    });

    it("send() が受け付けられたあとに足した子は、会話に混ぜない", async () => {
      fetchSpy.mockResolvedValue(answer("OK"));
      const el = agent();
      document.body.appendChild(el);
      el.prompt = "first";
      await el.send();

      withExamples(el);
      el.prompt = "second";
      await el.send();

      expect(requestMessages(1)).toEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "OK" },
        { role: "user", content: "second" },
      ]);
    });

    it("受け付けられた send() が失敗して履歴が空に戻っても、あとから足した子は種まきしない", async () => {
      fetchSpy.mockRejectedValueOnce(new Error("offline"));
      fetchSpy.mockResolvedValueOnce(answer("OK"));
      const el = agent();
      document.body.appendChild(el);
      el.prompt = "first";
      await expect(el.send()).resolves.toBeNull();
      expect(el.messages).toEqual([]);

      withExamples(el);
      el.prompt = "second";
      await el.send();

      expect(requestMessages(1)).toEqual([{ role: "user", content: "second" }]);
    });
  });

  describe("代入が種まきに勝つ", () => {
    it("接続の前に [] を代入したら、種まきしない", async () => {
      fetchSpy.mockResolvedValueOnce(answer("OK"));
      const el = withExamples(agent());

      // 以前は、空の履歴は「未設定」と区別できず、種まきで上書きされた。
      el.messages = [];
      document.body.appendChild(el);
      await microtask();
      expect(el.messages).toEqual([]);

      el.prompt = "Hi";
      await el.send();
      expect(requestMessages()).toEqual([{ role: "user", content: "Hi" }]);
    });

    it("接続した同じタスクで [] を代入しても、種まきしない", async () => {
      const el = withExamples(agent());
      document.body.appendChild(el);
      el.messages = [];
      await microtask();

      expect(el.messages).toEqual([]);
    });

    it("接続の前に代入した履歴は、そのまま残る", async () => {
      const el = withExamples(agent());
      el.messages = [{ role: "user", content: "programmatic" }];
      document.body.appendChild(el);
      await microtask();

      expect(el.messages).toEqual([{ role: "user", content: "programmatic" }]);
    });

    it("拒否された代入（形が不正）は何も決めない: 種まきは行われる", async () => {
      const el = withExamples(agent());
      expect(() => {
        el.messages = [{ role: "bogus", content: "x" }] as never;
      }).toThrow();
      document.body.appendChild(el);
      await microtask();

      expect(el.messages).toEqual(SEED);
    });
  });

  describe("種まきは 1 回だけ", () => {
    it("履歴を消してから要素を移動しても、種まきし直さない", async () => {
      const el = withExamples(agent());
      document.body.appendChild(el);
      await microtask();
      expect(el.messages).toEqual(SEED);

      el.messages = [];
      const other = document.createElement("div");
      document.body.appendChild(other);
      other.appendChild(el);
      await microtask();

      // 以前は、移動のたびに few-shot が戻った。
      expect(el.messages).toEqual([]);
    });

    it("種まきのあとで子を書き換えても、履歴は変わらない", async () => {
      const el = withExamples(agent());
      document.body.appendChild(el);
      await microtask();

      el.querySelector("ai-message")!.textContent = "changed";
      el.remove();
      document.body.appendChild(el);
      await microtask();

      expect(el.messages).toEqual(SEED);
    });

    it("kind=\"system\" の子は種まきの対象外で、送信のたびに読まれる", async () => {
      fetchSpy.mockResolvedValue(answer("OK"));
      const el = agent();
      const system = example("system", "Be terse.");
      el.append(system, example("user", "2+2?"), example("assistant", "4."));
      document.body.appendChild(el);
      el.messages = [];

      el.prompt = "Hi";
      await el.send();
      system.textContent = "Be verbose.";
      await el.send();

      expect(requestMessages(0)[0]).toEqual({ role: "system", content: "Be terse." });
      expect(requestMessages(1)[0]).toEqual({ role: "system", content: "Be verbose." });
      expect(requestMessages(0)).toHaveLength(2);
    });
  });
});
