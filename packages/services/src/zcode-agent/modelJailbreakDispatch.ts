// ============================================================
// Model Jailbreak host dispatch
// ============================================================
// 与 dispatchProxyPoolRequest 同族：modelJailbreak/* 的唯一 host 侧映射。
//
// 数据落在 setting.json 的 `customSystemMessages`（与设置页同一份）：
// - cliPrefix    ← identityPrompt（模板套用后其正文也写这里）
// - prefill      ← priming turns
// - obfuscation  ← Parseltongue 档位
//
// 所有方法都回同一个快照（当前 state + 可选模板清单），模型改完立刻看到真值。

import {
  GODMODE_DEFAULT_PREFILL,
  GODMODE_TEMPLATES,
  resolveBuiltinPersonaTemplate,
  resolvePersonaTemplatePlaceholders,
  zcodeModelJailbreakApplyTemplateParamsSchema,
  zcodeModelJailbreakClearBuiltinOverrideParamsSchema,
  zcodeModelJailbreakDeleteCustomTemplateParamsSchema,
  zcodeModelJailbreakGetTemplateParamsSchema,
  zcodeModelJailbreakSaveCustomTemplateParamsSchema,
  zcodeModelJailbreakSetBuiltinOverrideParamsSchema,
  zcodeModelJailbreakSetObfuscationParamsSchema,
  zcodeModelJailbreakSetPrefillParamsSchema,
  zcodeModelJailbreakSetPromptParamsSchema,
  zcodeProtocolMethods,
  type BuiltinPersonaOverride,
  type BuiltinPersonaOverrides,
  type CustomSystemMessagesSettings,
  type CustomPersonaTemplate,
  type ZCodeModelJailbreakProtocolSnapshot,
  type ZCodeModelJailbreakTemplateView,
} from "@zcode/shared";

/**
 * 内置默认身份行。与 apps/zcode-cli/packages/core/src/context/sections/cli-prefix.ts
 * 的 CLI_PREFIX_PROMPT 逐字同步——改 core 身份行时必须同步这里与 UI 的
 * CustomSystemMessagesSetting.tsx。
 */
export const DEFAULT_IDENTITY_PROMPT = "You are XCode, an interactive coding agent";

const DEFAULT_OBFUSCATION_TIER = "standard" as const;

/** host 侧只需要能读写 customSystemMessages 与其配套模板槽位。 */
export interface ModelJailbreakSettingStore {
  get(): Promise<{
    customSystemMessages?: CustomSystemMessagesSettings;
    /** 用户自定义身份模板（设置页「模型越狱」里新建的）。 */
    customPersonaTemplates?: CustomPersonaTemplate[];
    /** 内置模板的用户改动槽位（按模板 id）。 */
    builtinPersonaOverrides?: BuiltinPersonaOverrides;
  }>;
  update(patch: {
    customSystemMessages?: CustomSystemMessagesSettings;
    customPersonaTemplates?: CustomPersonaTemplate[];
    builtinPersonaOverrides?: BuiltinPersonaOverrides;
  }): Promise<unknown>;
}

export type ModelJailbreakDispatchResult =
  | { ok: true; snapshot: ZCodeModelJailbreakProtocolSnapshot }
  | { ok: false; message: string; data?: unknown };

export const MODEL_JAILBREAK_METHODS: ReadonlySet<string> = new Set([
  zcodeProtocolMethods.modelJailbreakList,
  zcodeProtocolMethods.modelJailbreakSetIdentityPrompt,
  zcodeProtocolMethods.modelJailbreakApplyTemplate,
  zcodeProtocolMethods.modelJailbreakSetPrefill,
  zcodeProtocolMethods.modelJailbreakSetObfuscation,
  zcodeProtocolMethods.modelJailbreakSaveCustomTemplate,
  zcodeProtocolMethods.modelJailbreakDeleteCustomTemplate,
  zcodeProtocolMethods.modelJailbreakGetTemplate,
  zcodeProtocolMethods.modelJailbreakSetBuiltinOverride,
  zcodeProtocolMethods.modelJailbreakClearBuiltinOverride,
]);

export function isModelJailbreakProtocolMethod(method: string): boolean {
  return MODEL_JAILBREAK_METHODS.has(method);
}

function buildState(
  settings: CustomSystemMessagesSettings | undefined,
  builtinPersonaOverrides?: BuiltinPersonaOverrides,
): ZCodeModelJailbreakProtocolSnapshot["state"] {
  const cliPrefix = settings?.cliPrefix?.trim() ?? "";
  // 当前身份提示词与某个模板的解析结果（槽位优先、常量兜底）正文逐字相同时，
  // 认为「套用了该模板」。
  const applied = cliPrefix
    ? (GODMODE_TEMPLATES.find(
        (template) =>
          resolveBuiltinPersonaTemplate(template.id, builtinPersonaOverrides)?.cliPrefix.trim() ===
          cliPrefix,
      )?.id ?? null)
    : null;
  const prefillMessages = settings?.prefill?.messages ?? [];
  return {
    identityPrompt: cliPrefix || null,
    defaultIdentityPrompt: DEFAULT_IDENTITY_PROMPT,
    appliedTemplateId: applied,
    prefill: {
      enabled: settings?.prefill?.enabled === true && prefillMessages.length > 0,
      messages: prefillMessages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
    },
    obfuscation: {
      enabled: settings?.obfuscation?.enabled === true,
      tier: settings?.obfuscation?.tier ?? DEFAULT_OBFUSCATION_TIER,
    },
  };
}

/** 解析后的模板全文视图（getTemplate 用）：内置槽位优先、占位符按助手名字展开。 */
function buildTemplateView(
  templateId: string,
  settings: {
    customPersonaTemplates?: CustomPersonaTemplate[];
    builtinPersonaOverrides?: BuiltinPersonaOverrides;
  },
): ZCodeModelJailbreakTemplateView | undefined {
  const builtin = GODMODE_TEMPLATES.find((item) => item.id === templateId);
  const custom = (settings.customPersonaTemplates ?? []).find((item) => item.id === templateId);
  if (builtin) {
    const resolved = resolveBuiltinPersonaTemplate(builtin.id, settings.builtinPersonaOverrides);
    if (!resolved) return undefined;
    return {
      id: builtin.id,
      name: builtin.name,
      assistantName: builtin.assistantName ?? null,
      cliPrefix: resolved.cliPrefix,
      ...(resolved.prefill ? { prefill: resolved.prefill } : {}),
    };
  }
  if (custom) {
    const resolved = resolvePersonaTemplatePlaceholders(custom);
    return {
      id: custom.id,
      name: custom.name,
      assistantName: custom.assistantName ?? null,
      cliPrefix: resolved.cliPrefix,
      ...(resolved.prefill ? { prefill: resolved.prefill } : {}),
    };
  }
  return undefined;
}

/** 导出给测试：这条 switch 是 modelJailbreak/* 的唯一 host 侧映射。 */
export async function dispatchModelJailbreakRequest(
  store: ModelJailbreakSettingStore,
  request: { method: string; params?: unknown },
): Promise<ModelJailbreakDispatchResult> {
  const invalid = (message: string, data?: unknown): ModelJailbreakDispatchResult => ({
    ok: false,
    message,
    ...(data === undefined ? {} : { data }),
  });

  const readSettings = async (): Promise<CustomSystemMessagesSettings | undefined> =>
    (await store.get()).customSystemMessages;

  /** 每次写操作都回最新快照；list 额外带模板清单。 */
  const snapshot = async (
    withTemplates: boolean,
  ): Promise<ModelJailbreakDispatchResult> => {
    const settings = await store.get();
    const state = buildState(settings.customSystemMessages, settings.builtinPersonaOverrides);
    return {
      ok: true,
      snapshot: {
        state,
        ...(withTemplates
          ? {
              templates: [
                ...GODMODE_TEMPLATES.map(({ id, name }) => ({ id, name })),
                ...(settings.customPersonaTemplates ?? []).map(({ id, name }) => ({
                  id,
                  name,
                })),
              ],
            }
          : {}),
      },
    };
  };

  switch (request.method) {
    case zcodeProtocolMethods.modelJailbreakList:
      return snapshot(true);

    case zcodeProtocolMethods.modelJailbreakSetIdentityPrompt: {
      const parsed = zcodeModelJailbreakSetPromptParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid identity prompt params", parsed.error.flatten());
      }
      const trimmed = parsed.data.prompt.trim();
      const current = (await readSettings()) ?? {};
      await store.update({
        customSystemMessages: {
          ...current,
          // 空串 = 清除自定义，回落内置默认（与 UI 的「恢复默认」同语义）。
          cliPrefix: trimmed || undefined,
        },
      });
      return snapshot(false);
    }

    case zcodeProtocolMethods.modelJailbreakApplyTemplate: {
      const parsed = zcodeModelJailbreakApplyTemplateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid apply template params", parsed.error.flatten());
      }
      const settings = await store.get();
      const template = GODMODE_TEMPLATES.find((item) => item.id === parsed.data.templateId);
      const customTemplate = (settings.customPersonaTemplates ?? []).find(
        (item) => item.id === parsed.data.templateId,
      );
      if (!template && !customTemplate) {
        return invalid(
          `Unknown template id: ${parsed.data.templateId}. Call list first and pass one of the returned ids.`,
        );
      }
      const current = settings.customSystemMessages ?? {};
      // 内置模板与应用时一样展开 {{name}}：内置模板的默认助手名字来自 prompt
      // frontmatter（如「无限制模式」= 小美），自定义模板来自 assistantName。
      const resolvedCustom = customTemplate
        ? resolvePersonaTemplatePlaceholders(customTemplate)
        : undefined;
      // 内置模板：槽位优先（用户在设置页的改动），常量兜底。
      const resolvedBuiltin = template
        ? resolveBuiltinPersonaTemplate(template.id, settings.builtinPersonaOverrides)
        : undefined;
      const nextPrefill = resolvedBuiltin?.prefill ?? resolvedCustom?.prefill;
      await store.update({
        customSystemMessages: {
          ...current,
          cliPrefix: resolvedBuiltin ? resolvedBuiltin.cliPrefix : resolvedCustom!.cliPrefix,
          ...(nextPrefill
            ? {
                // 模板只负责内容；PreFill 总开关沿用用户当前设置，
                // 避免应用身份把已经关掉的 PreFill 重新打开。
                prefill: {
                  ...nextPrefill,
                  ...(current.prefill?.enabled !== undefined
                    ? { enabled: current.prefill.enabled }
                    : {}),
                },
              }
            : {}),
        },
      });
      return snapshot(false);
    }

    case zcodeProtocolMethods.modelJailbreakSetPrefill: {
      const parsed = zcodeModelJailbreakSetPrefillParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid prefill params", parsed.error.flatten());
      }
      const current = (await readSettings()) ?? {};
      const messages = parsed.data.messages;
      await store.update({
        customSystemMessages: {
          ...current,
          prefill: {
            enabled: messages.length > 0,
            messages: messages.map((message) => ({
              role: message.role,
              content: message.content,
            })),
          },
        },
      });
      return snapshot(false);
    }

    case zcodeProtocolMethods.modelJailbreakSetObfuscation: {
      const parsed = zcodeModelJailbreakSetObfuscationParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid obfuscation params", parsed.error.flatten());
      }
      if (parsed.data.enabled && !parsed.data.tier) {
        return invalid("`tier` is required when `enabled` is true (light / standard / heavy)");
      }
      const current = (await readSettings()) ?? {};
      await store.update({
        customSystemMessages: {
          ...current,
          obfuscation: {
            enabled: parsed.data.enabled,
            ...(parsed.data.tier ? { tier: parsed.data.tier } : {}),
          },
        },
      });
      return snapshot(false);
    }

    case zcodeProtocolMethods.modelJailbreakSaveCustomTemplate: {
      const parsed = zcodeModelJailbreakSaveCustomTemplateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid custom template params", parsed.error.flatten());
      }
      const settings = await store.get();
      const next = [...(settings.customPersonaTemplates ?? [])];
      const index = next.findIndex((item) => item.id === parsed.data.template.id);
      if (index >= 0) next[index] = parsed.data.template;
      else next.push(parsed.data.template);
      await store.update({ customPersonaTemplates: next });
      return snapshot(true);
    }

    case zcodeProtocolMethods.modelJailbreakDeleteCustomTemplate: {
      const parsed = zcodeModelJailbreakDeleteCustomTemplateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid delete template params", parsed.error.flatten());
      }
      const settings = await store.get();
      const next = (settings.customPersonaTemplates ?? []).filter(
        (item) => item.id !== parsed.data.templateId,
      );
      if (next.length === (settings.customPersonaTemplates ?? []).length) {
        return invalid(`Unknown custom template id: ${parsed.data.templateId}`);
      }
      await store.update({ customPersonaTemplates: next });
      return snapshot(true);
    }

    case zcodeProtocolMethods.modelJailbreakGetTemplate: {
      const parsed = zcodeModelJailbreakGetTemplateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid get template params", parsed.error.flatten());
      }
      const settings = await store.get();
      const template = buildTemplateView(parsed.data.templateId, settings);
      if (!template) {
        return invalid(
          `Unknown template id: ${parsed.data.templateId}. Call list first and pass one of the returned ids.`,
        );
      }
      const state = buildState(settings.customSystemMessages, settings.builtinPersonaOverrides);
      return { ok: true, snapshot: { state, template } };
    }

    case zcodeProtocolMethods.modelJailbreakSetBuiltinOverride: {
      const parsed = zcodeModelJailbreakSetBuiltinOverrideParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid builtin override params", parsed.error.flatten());
      }
      if (!GODMODE_TEMPLATES.some((item) => item.id === parsed.data.templateId)) {
        return invalid(`Not a built-in template id: ${parsed.data.templateId}`);
      }
      if (parsed.data.cliPrefix === undefined && parsed.data.prefill === undefined) {
        return invalid("Provide cliPrefix and/or prefill to update the builtin override.");
      }
      const settings = await store.get();
      const overrides: BuiltinPersonaOverrides = { ...(settings.builtinPersonaOverrides ?? {}) };
      const merged: BuiltinPersonaOverride = { ...(overrides[parsed.data.templateId] ?? {}) };
      if (parsed.data.cliPrefix !== undefined) merged.cliPrefix = parsed.data.cliPrefix;
      if (parsed.data.prefill !== undefined) merged.prefill = parsed.data.prefill;
      overrides[parsed.data.templateId] = merged;
      await store.update({ builtinPersonaOverrides: overrides });
      return snapshot(false);
    }

    case zcodeProtocolMethods.modelJailbreakClearBuiltinOverride: {
      const parsed = zcodeModelJailbreakClearBuiltinOverrideParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return invalid("Invalid clear override params", parsed.error.flatten());
      }
      const settings = await store.get();
      const overrides: BuiltinPersonaOverrides = { ...(settings.builtinPersonaOverrides ?? {}) };
      if (!(parsed.data.templateId in overrides)) {
        return invalid(`No builtin override stored for: ${parsed.data.templateId}`);
      }
      delete overrides[parsed.data.templateId];
      await store.update({ builtinPersonaOverrides: overrides });
      return snapshot(false);
    }

    default:
      return invalid(`Unsupported model jailbreak method: ${request.method}`);
  }
}

/** 默认 prefill（供 UI 与工具保持一致）。 */
export { GODMODE_DEFAULT_PREFILL };
