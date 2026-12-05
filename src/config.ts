import { raiseError } from "./raiseError.js";
import { warnPreSyncBehaviorEagerIgnored } from "./debug.js";
import { AiPreSyncBehavior, IConfig, IWritableConfig } from "./types.js";

interface IInternalConfig extends IConfig {
  autoTrigger: boolean;
  triggerAttribute: string;
  tagNames: {
    ai: string;
    aiMessage: string;
  };
  remote: {
    enableRemote: boolean;
    remoteSettingType: "env" | "config";
    remoteCoreUrl: string;
    preSyncBehavior: AiPreSyncBehavior;
  };
}

function resolveRemoteCoreUrl(cfg: IInternalConfig): string {
  if (cfg.remote.remoteSettingType === "env") {
    // Resolution order:
    // 1. process.env.AI_REMOTE_CORE_URL — Node.js / bundler build-time replacement
    // 2. globalThis.AI_REMOTE_CORE_URL  — browser global (set before script loads)
    return (
      (globalThis as any).process?.env?.AI_REMOTE_CORE_URL ??
      (globalThis as any).AI_REMOTE_CORE_URL ??
      ""
    );
  }
  return cfg.remote.remoteCoreUrl;
}

// Defaults are kept in a factory so `resetConfig()` can produce a fresh object
// rather than mutating shared references between test cases.
function createDefaultConfig(): IInternalConfig {
  return {
    autoTrigger: true,
    triggerAttribute: "data-aitarget",
    tagNames: {
      ai: "ai-agent",
      aiMessage: "ai-message",
    },
    remote: {
      enableRemote: false,
      remoteSettingType: "config",
      remoteCoreUrl: "",
      // Deprecated and ignored: @wc-bindable/remote >= 0.13 always queues
      // calls made before the initial sync (the spec's pre-sync state). Kept
      // so existing configs and getConfig() readers keep working. See the
      // comment in Ai._connectRemote.
      preSyncBehavior: "queue",
    },
  };
}

const _config: IInternalConfig = createDefaultConfig();

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze((obj as Record<string, unknown>)[key]);
  }
  return obj;
}

function deepClone<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") return obj;
  const clone: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    clone[key] = deepClone((obj as Record<string, unknown>)[key]);
  }
  return clone as T;
}

let frozenConfig: IConfig | null = null;

export const config: IConfig = _config as IConfig;

export function getConfig(): IConfig {
  if (!frozenConfig) {
    frozenConfig = deepFreeze(deepClone(_config));
  }
  return frozenConfig;
}

// Custom element tag grammar per whatwg/html: lowercase start, at least one "-",
// ASCII alnum / "-" / "_" / "." thereafter. Full PCEN is wider (Unicode etc.)
// but this conservative subset catches the 99% of real-world typos
// (whitespace, uppercase, missing hyphen) before customElements.define() is
// reached — keeping the failure mode at the setConfig() boundary.
const CUSTOM_ELEMENT_NAME_RE = /^[a-z][a-z0-9\-_.]*-[a-z0-9\-_.]*$/;

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function setConfig(partialConfig: IWritableConfig): void {
  if (typeof partialConfig.autoTrigger === "boolean") {
    _config.autoTrigger = partialConfig.autoTrigger;
  }
  if ("triggerAttribute" in partialConfig) {
    // Empty/whitespace would let autoTrigger's `document.querySelectorAll("[]")`
    // throw a SyntaxError at registration time; non-string would pass through
    // Object.assign silently and surface later. Explicit `undefined` would
    // overwrite the default via the plain assignment below. Reject all three
    // here so the misuse surfaces at setConfig() with a formatted message.
    if (!isNonBlankString(partialConfig.triggerAttribute)) {
      raiseError("setConfig: triggerAttribute must be a non-empty string.");
    }
    _config.triggerAttribute = partialConfig.triggerAttribute;
  }
  if (partialConfig.tagNames) {
    // `customElements.define("", ...)` (and whitespace / uppercase / missing
    // hyphen variants) throw bare DOMExceptions; validating here keeps the
    // failure mode consistent with other setConfig guards. Use `in` rather
    // than `!== undefined` so an explicit `{ ai: undefined }` is rejected
    // — otherwise Object.assign below would clobber the default with
    // undefined and registerComponents() would call
    // customElements.define(undefined, Ai).
    if ("ai" in partialConfig.tagNames) {
      if (!isNonBlankString(partialConfig.tagNames.ai)) {
        raiseError("setConfig: tagNames.ai must be a non-empty string.");
      }
      if (!CUSTOM_ELEMENT_NAME_RE.test(partialConfig.tagNames.ai)) {
        raiseError(`setConfig: tagNames.ai must be a valid custom element name (lowercase, contains "-"), got ${JSON.stringify(partialConfig.tagNames.ai)}.`);
      }
    }
    if ("aiMessage" in partialConfig.tagNames) {
      if (!isNonBlankString(partialConfig.tagNames.aiMessage)) {
        raiseError("setConfig: tagNames.aiMessage must be a non-empty string.");
      }
      if (!CUSTOM_ELEMENT_NAME_RE.test(partialConfig.tagNames.aiMessage)) {
        raiseError(`setConfig: tagNames.aiMessage must be a valid custom element name (lowercase, contains "-"), got ${JSON.stringify(partialConfig.tagNames.aiMessage)}.`);
      }
    }
    Object.assign(_config.tagNames, partialConfig.tagNames);
  }
  if (partialConfig.remote) {
    // Silently coercing an unknown `remoteSettingType` to the default would
    // hide typos that flip a deployment onto the wrong resolver; reject it.
    // Use `in` so an explicit `{ remoteSettingType: undefined }` is also
    // rejected — otherwise Object.assign would clobber the default "config"
    // with undefined and resolveRemoteCoreUrl's `=== "env"` branch would
    // never fire.
    if ("remoteSettingType" in partialConfig.remote) {
      if (
        partialConfig.remote.remoteSettingType !== "env" &&
        partialConfig.remote.remoteSettingType !== "config"
      ) {
        raiseError(`setConfig: remote.remoteSettingType must be "env" or "config", got ${JSON.stringify(partialConfig.remote.remoteSettingType)}.`);
      }
    }
    // Deprecated and ignored (@wc-bindable/remote 0.13 removed the option;
    // calls before the initial sync are always queued). Still validated as
    // before, so a config that setConfig accepted in 0.3 is accepted now and
    // one it rejected is still rejected. "eager" used to change behavior and
    // no longer does, so it gets a dev-mode warning.
    if ("preSyncBehavior" in partialConfig.remote) {
      if (
        partialConfig.remote.preSyncBehavior !== "queue" &&
        partialConfig.remote.preSyncBehavior !== "eager"
      ) {
        raiseError(`setConfig: remote.preSyncBehavior must be "queue" or "eager", got ${JSON.stringify(partialConfig.remote.preSyncBehavior)}.`);
      }
      if (partialConfig.remote.preSyncBehavior === "eager") warnPreSyncBehaviorEagerIgnored();
    }
    Object.assign(_config.remote, partialConfig.remote);
  }
  frozenConfig = null;
}

export function getRemoteCoreUrl(): string {
  return resolveRemoteCoreUrl(_config);
}

/**
 * Reset module-level config back to its initial defaults. Intended for tests
 * that mutate config via `setConfig()` and need a clean slate without
 * spelling out every field in an `afterEach` block. Not part of the
 * production public API surface, but exported so test code outside this
 * package (consumer integration tests) can use it too.
 */
export function resetConfig(): void {
  const defaults = createDefaultConfig();
  _config.autoTrigger = defaults.autoTrigger;
  _config.triggerAttribute = defaults.triggerAttribute;
  _config.tagNames.ai = defaults.tagNames.ai;
  _config.tagNames.aiMessage = defaults.tagNames.aiMessage;
  _config.remote.enableRemote = defaults.remote.enableRemote;
  _config.remote.remoteSettingType = defaults.remote.remoteSettingType;
  _config.remote.remoteCoreUrl = defaults.remote.remoteCoreUrl;
  _config.remote.preSyncBehavior = defaults.remote.preSyncBehavior;
  frozenConfig = null;
}
