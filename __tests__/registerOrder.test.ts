import { describe, it, expect, vi, afterEach } from "vitest";

// このファイルは、要素が文書に置かれた後で初めて registerComponents() を
// 呼ぶ順序を検証する（`<script type="module">` や body 末尾の script から
// bootstrapAi() を呼ぶページの順序）。customElements の登録はファイルごとに
// 一度しか行えないので、他のテストとは別ファイルにしてある。

describe("registerComponents: 文書に要素がある状態での登録順", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("<ai-agent> の upgrade 時点で <ai-message> は登録済みで、partner 未登録の警告を出さない", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // ライブラリを読み込む前に、マークアップを文書へ置く。
    document.body.innerHTML = `
      <ai-agent provider="anthropic" model="claude-opus-5-5" base-url="/api/anthropic" max-tokens="256" no-stream>
        <ai-message kind="system">You write forms.</ai-message>
        <ai-message kind="user">Example question</ai-message>
        <ai-message kind="assistant">Example answer</ai-message>
      </ai-agent>`;

    // <ai-agent> の connectedCallback が走った時点で <ai-message> が登録済みかを
    // 記録する。define の中で upgrade されるので、define の順序がそのまま出る。
    const { Ai } = await import("../src/components/Ai");
    const { AiMessageElement } = await import("../src/components/AiMessage");
    const registeredAtUpgrade: boolean[] = [];
    const originalConnected = Ai.prototype.connectedCallback;
    vi.spyOn(Ai.prototype, "connectedCallback").mockImplementation(function (this: InstanceType<typeof Ai>) {
      registeredAtUpgrade.push(customElements.get("ai-message") === AiMessageElement);
      return originalConnected.call(this);
    });

    const { registerComponents } = await import("../src/registerComponents");
    registerComponents();

    expect(customElements.get("ai-agent")).toBe(Ai);
    expect(customElements.get("ai-message")).toBe(AiMessageElement);
    const messages = warnSpy.mock.calls.map(args => args.map(String).join(" "));
    expect(messages.filter(m => m.includes("partner element is not registered"))).toEqual([]);
    expect(registeredAtUpgrade).toEqual([true]);

    // 子の <ai-message> は、順序を入れ替えても読まれる: system は送信ごとに
    // options.system になり、user / assistant は履歴の種になる。
    await new Promise<void>(resolve => queueMicrotask(resolve));
    const el = document.querySelector("ai-agent") as InstanceType<typeof Ai>;
    expect(el.messages).toEqual([
      { role: "user", content: "Example question" },
      { role: "assistant", content: "Example answer" },
    ]);

    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    el.prompt = "hello";
    await el.send();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].system).toBe("You write forms.");
  });
});
