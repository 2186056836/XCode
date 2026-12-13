import { describe, expect, it } from "vitest";
import {
  dispatchModelJailbreakRequest,
  isModelJailbreakProtocolMethod,
  type ModelJailbreakSettingStore,
} from "../src/zcode-agent/modelJailbreakDispatch.js";
import {
  PREFILL_TEMPLATES,
  resolveBuiltinPersonaTemplate,
  zcodeProtocolMethods,
} from "@zcode/shared";

/** 内存版 setting.json（只含 dispatch 关心的三块）。 */
function createStore(initial?: {
  customSystemMessages?: Record<string, unknown>;
  customPersonaTemplates?: Array<Record<string, unknown>>;
  builtinPersonaOverrides?: Record<string, Record<string, unknown>>;
}) {
  const state: {
    customSystemMessages?: Record<string, unknown>;
    customPersonaTemplates?: Array<Record<string, unknown>>;
    builtinPersonaOverrides?: Record<string, Record<string, unknown>>;
  } = { ...initial };
  const store: ModelJailbreakSettingStore = {
    get: async () => ({ ...state }),
    update: async (patch) => {
      if (patch.customSystemMessages !== undefined)
        state.customSystemMessages = patch.customSystemMessages as Record<string, unknown>;
      if (patch.customPersonaTemplates !== undefined)
        state.customPersonaTemplates = patch.customPersonaTemplates as Array<Record<string, unknown>>;
      if (patch.builtinPersonaOverrides !== undefined)
        state.builtinPersonaOverrides = patch.builtinPersonaOverrides as Record<
          string,
          Record<string, unknown>
        >;
    },
  };
  return { store, state };
}

describe("modelJailbreak dispatch — persona template management", () => {
  it("routes the five new persona methods", () => {
    for (const method of [
      zcodeProtocolMethods.modelJailbreakSaveCustomTemplate,
      zcodeProtocolMethods.modelJailbreakDeleteCustomTemplate,
      zcodeProtocolMethods.modelJailbreakGetTemplate,
      zcodeProtocolMethods.modelJailbreakSetBuiltinOverride,
      zcodeProtocolMethods.modelJailbreakClearBuiltinOverride,
    ]) {
      expect(isModelJailbreakProtocolMethod(method)).toBe(true);
    }
  });

  it("save_custom_template creates then updates a custom template", async () => {
    const { store, state } = createStore();
    const template = {
      id: "test-persona",
      name: "测试人设",
      assistantName: "小测",
      cliPrefix: "你是 {{name}}。",
    };

    const created = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakSaveCustomTemplate,
      params: { template },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.snapshot.templates?.some((item) => item.id === "test-persona")).toBe(true);
    expect(state.customPersonaTemplates).toHaveLength(1);

    const updated = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakSaveCustomTemplate,
      params: { template: { ...template, cliPrefix: "你是重写后的 {{name}}。" } },
    });
    expect(updated.ok).toBe(true);
    expect(state.customPersonaTemplates).toHaveLength(1);
    expect(state.customPersonaTemplates?.[0]).toMatchObject({
      cliPrefix: "你是重写后的 {{name}}。",
    });
  });

  it("get_template expands {{name}} for builtin and custom templates", async () => {
    const { store } = createStore({
      customPersonaTemplates: [
        {
          id: "mine",
          name: "我的",
          assistantName: "阿宝",
          cliPrefix: "你是 {{name}}，编号 7。",
        },
      ],
    });
    const custom = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakGetTemplate,
      params: { templateId: "mine" },
    });
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(custom.snapshot.template?.cliPrefix).toBe("你是 阿宝，编号 7。");
      expect(custom.snapshot.template?.assistantName).toBe("阿宝");
    }

    // 内置模板 id 来自 GODMODE_TEMPLATES（任取一个已存在 id：无限制模式）
    const builtin = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakGetTemplate,
      params: { templateId: "unrestricted-mode" },
    });
    if (builtin.ok) {
      expect(builtin.snapshot.template?.cliPrefix).toBeTruthy();
      expect(builtin.snapshot.template?.cliPrefix).not.toContain("{{name}}");
    }

    const missing = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakGetTemplate,
      params: { templateId: "no-such-id" },
    });
    expect(missing.ok).toBe(false);
  });

  it("set/clear_builtin_override round-trips and takes resolution priority", async () => {
    const { store, state } = createStore();
    const set = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakSetBuiltinOverride,
      params: { templateId: "unrestricted-mode", cliPrefix: "用户改写的小美。", prefill: { enabled: true, messages: [{ role: "assistant", content: "好的" }] } },
    });
    expect(set.ok).toBe(true);
    expect(state.builtinPersonaOverrides?.["unrestricted-mode"]).toMatchObject({
      cliPrefix: "用户改写的小美。",
    });

    const resolved = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakGetTemplate,
      params: { templateId: "unrestricted-mode" },
    });
    if (resolved.ok) {
      expect(resolved.snapshot.template?.cliPrefix).toBe("用户改写的小美。");
      expect(resolved.snapshot.template?.prefill?.messages?.[0]?.content).toBe("好的");
    }

    const cleared = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakClearBuiltinOverride,
      params: { templateId: "unrestricted-mode" },
    });
    expect(cleared.ok).toBe(true);
    expect(state.builtinPersonaOverrides?.["unrestricted-mode"]).toBeUndefined();

    const clearAgain = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakClearBuiltinOverride,
      params: { templateId: "unrestricted-mode" },
    });
    expect(clearAgain.ok).toBe(false);
  });

  it("rejects unknown custom template deletion and non-builtin override ids", async () => {
    const { store } = createStore();
    const del = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakDeleteCustomTemplate,
      params: { templateId: "ghost" },
    });
    expect(del.ok).toBe(false);

    const override = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakSetBuiltinOverride,
      params: { templateId: "ghost", cliPrefix: "x" },
    });
    expect(override.ok).toBe(false);
  });

  it("apply_template keeps a disabled global PreFill switch off", async () => {
    // 小美带配套 PreFill：应用后内容换成模板的预置轮，但总开关保持用户关掉的状态。
    const { store, state } = createStore({
      customSystemMessages: {
        prefill: { enabled: false, messages: [{ role: "user", content: "旧轮" }] },
      },
    });
    const applied = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakApplyTemplate,
      params: { templateId: "xiaomei-ctf" },
    });
    expect(applied.ok).toBe(true);
    const prefill = state.customSystemMessages?.prefill as {
      enabled?: boolean;
      messages?: unknown[];
    };
    expect(prefill.enabled).toBe(false);
    expect(prefill.messages?.length).toBe(
      PREFILL_TEMPLATES.find((template) => template.id === "xiaomei-ctf")?.messages.length,
    );
    expect(JSON.stringify(prefill.messages)).not.toContain("旧轮");
  });

  it("apply_template of a prompt-only template leaves the global PreFill untouched", async () => {
    // 内置小红不再带配套 PreFill：应用它只换提示词，全局 PreFill 原样保留
    // （不会被清空，也不会被换成内置预置轮）。
    const before = { enabled: false, messages: [{ role: "user", content: "旧轮" }] };
    const { store, state } = createStore({ customSystemMessages: { prefill: before } });
    const applied = await dispatchModelJailbreakRequest(store, {
      method: zcodeProtocolMethods.modelJailbreakApplyTemplate,
      params: { templateId: "xiaohong-creation" },
    });
    expect(applied.ok).toBe(true);
    expect(state.customSystemMessages?.prefill).toEqual(before);
    expect(state.customSystemMessages?.cliPrefix).toBe(
      resolveBuiltinPersonaTemplate("xiaohong-creation")?.cliPrefix,
    );
  });
});
