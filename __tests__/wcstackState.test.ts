import { describe, it, expect, vi, afterEach } from "vitest";
import "@wcstack/state/auto";
import { getBindingsReady } from "@wcstack/state";
import { Ai } from "../src/components/Ai";
import { AiCore } from "../src/core/AiCore";
import { registerComponents } from "../src/registerComponents";

registerComponents();

// examples/local/wcstack-state と examples/remote/wcstack-state の <ai-agent> と同じ束縛。
// @wcstack/state は既定の設定のまま（1.21 以降、宣言にないメンバーの束縛は root の初期化を
// 失敗させ、properties にしかないメンバーには書き込まない）。
const BINDINGS = [
  "prompt: userInput",
  "trigger: sendRequested",
  "content: assistantText",
  "messages: chatHistory",
  "loading: isLoading",
  "streaming: isStreaming",
  "error: aiError",
  "usage: usage",
].join("; ");

const INITIAL = {
  userInput: "", sendRequested: false, assistantText: "", chatHistory: [],
  isLoading: false, isStreaming: false, aiError: null, usage: null,
  model: "model-a", other: "ok",
};

async function mount(extraBindings = ""): Promise<{ el: Ai; stateEl: any }> {
  document.body.innerHTML = `
    <wcs-state json='${JSON.stringify(INITIAL)}'></wcs-state>
    <ai-agent provider="openai" model="m" base-url="http://localhost:1"
      data-wcs="${BINDINGS}${extraBindings}"></ai-agent>
    <p id="other" data-wcs="textContent: other"></p>`;
  const stateEl = document.querySelector("wcs-state") as any;
  await stateEl.connectedCallbackPromise;
  await getBindingsReady(document);
  return { el: document.querySelector("ai-agent") as Ai, stateEl };
}

/** Updates settle on the microtask queue (state README, Testing). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("<ai-agent> を @wcstack/state の既定の設定でつなぐ（examples/*/wcstack-state）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("<wcs-state> の初期化が失敗せず、同じ root の他の束縛もつながる", async () => {
    await mount();
    expect(document.getElementById("other")!.textContent).toBe("ok");
  });

  it("store が書いた prompt を持って、trigger から send() が呼ばれ、trigger は store に戻る", async () => {
    let promptAtSend: unknown;
    const send = vi.spyOn(Ai.prototype, "send").mockImplementation(async function (this: Ai) {
      promptAtSend = this.prompt;
      return null;
    });
    const { stateEl } = await mount();

    // サンプルの sendMessage() と同じ順序（prompt を先に書く）
    await stateEl.createStateAsync("writable", async (state: any) => {
      state.userInput = "hello";
      state.sendRequested = true;
    });
    await settle();

    expect(send).toHaveBeenCalledOnce();
    expect(promptAtSend).toBe("hello");
    await stateEl.createStateAsync("readonly", async (state: any) => {
      expect(state.sendRequested).toBe(false);
    });
  });

  it("宣言した他の入力も store から書き込まれる", async () => {
    const { el, stateEl } = await mount("; model: model");
    expect(el.model).toBe("model-a");
    await stateEl.createStateAsync("writable", async (state: any) => {
      state.model = "model-b";
    });
    await settle();
    expect(el.model).toBe("model-b");
  });
});

describe("Ai.wcBindable の inputs", () => {
  const names = (list: readonly { name: string }[] | undefined) => (list ?? []).map((entry) => entry.name);

  it("prompt と trigger を宣言し、trigger は properties にも置く", () => {
    expect(names(Ai.wcBindable.inputs)).toEqual(expect.arrayContaining(["prompt", "trigger"]));
    expect(names(Ai.wcBindable.properties)).toContain("trigger");
  });

  it("Core の inputs を引き継ぎ、Core の宣言（remote の宣言）は変えない", () => {
    expect(names(AiCore.wcBindable.inputs)).toEqual(["provider", "messages"]);
    expect(Ai.wcBindable.inputs!.slice(0, 2)).toEqual(AiCore.wcBindable.inputs);
  });

  it("1 回のリクエストを決める入力は宣言し、送り先と資格情報の設定は宣言しない", () => {
    const declared = names(Ai.wcBindable.inputs);
    for (const name of ["model", "system", "stream", "temperature", "maxTokens", "tools", "toolChoice",
      "maxToolRoundtrips", "responseSchema", "responseSchemaName"]) {
      expect(declared).toContain(name);
    }
    for (const name of ["apiKey", "forwardCredentials", "baseUrl", "apiVersion", "streamOptions", "providerOptions"]) {
      expect(declared).not.toContain(name);
    }
  });

  it("宣言した入力は、すべて要素のプロパティとして読み書きできる", () => {
    const el = document.createElement("ai-agent") as Ai;
    for (const { name } of Ai.wcBindable.inputs!) {
      const descriptor = Object.getOwnPropertyDescriptor(Ai.prototype, name);
      expect(descriptor?.set, name).toBeTypeOf("function");
      expect(descriptor?.get, name).toBeTypeOf("function");
    }
    expect(el).toBeInstanceOf(Ai);
  });

  it("attribute を書く入力は、その名前の属性で読み書きされる", () => {
    const el = document.createElement("ai-agent") as Ai;
    for (const { name, attribute } of Ai.wcBindable.inputs!) {
      if (!attribute) continue;
      el.setAttribute(attribute, "7");
      expect(String((el as any)[name]), name).toBe("7");
    }
  });
});
