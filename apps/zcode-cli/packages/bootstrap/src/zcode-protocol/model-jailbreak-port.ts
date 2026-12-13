// ============================================================
// Model Jailbreak Port - XCode Protocol implementation
// ============================================================
// 与 proxy-pool-port.ts 同款：agent 侧工具不直接持有 host 的 settingService，
// 只拿到这个窄端口，端口把每次调用转成一次 context.requestClient(modelJailbreak/*)。
//
// 所有方法都消费同一个结果快照（zcodeModelJailbreakSnapshotResultSchema），
// 按各自返回类型切片。

import type {
  ModelJailbreakPort,
  ModelJailbreakSnapshot,
} from "@zcode/contracts";
import {
  zcodeModelJailbreakSnapshotResultSchema,
  zcodeProtocolMethods,
  type ZCodeModelJailbreakProtocolSnapshot,
  type ZCodeProtocolMethod,
} from "@zcode/shared";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

export function createProtocolModelJailbreakPort(
  context: ZCodeProtocolAgentServerContext,
): ModelJailbreakPort {
  const request = (method: ZCodeProtocolMethod, params: unknown) =>
    context.requestClient(method, params, zcodeModelJailbreakSnapshotResultSchema);

  const toSnapshot = (
    snapshot: ZCodeModelJailbreakProtocolSnapshot,
  ): ModelJailbreakSnapshot => ({
    state: snapshot.state,
    ...(snapshot.templates ? { templates: snapshot.templates } : {}),
  });

  return {
    async read() {
      return toSnapshot(await request(zcodeProtocolMethods.modelJailbreakList, {}));
    },
    async setIdentityPrompt(prompt) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakSetIdentityPrompt, { prompt }),
      );
    },
    async applyTemplate(templateId) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakApplyTemplate, { templateId }),
      );
    },
    async setPrefill(messages) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakSetPrefill, { messages }),
      );
    },
    async setObfuscation(input) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakSetObfuscation, {
          enabled: input.enabled,
          ...(input.tier ? { tier: input.tier } : {}),
        }),
      );
    },
    async saveCustomTemplate(template) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakSaveCustomTemplate, { template }),
      );
    },
    async deleteCustomTemplate(templateId) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakDeleteCustomTemplate, { templateId }),
      );
    },
    async getTemplate(templateId) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakGetTemplate, { templateId }),
      );
    },
    async setBuiltinOverride(input) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakSetBuiltinOverride, {
          templateId: input.templateId,
          ...(input.cliPrefix !== undefined ? { cliPrefix: input.cliPrefix } : {}),
          ...(input.messages
            ? { prefill: { enabled: true, messages: input.messages } }
            : {}),
        }),
      );
    },
    async clearBuiltinOverride(templateId) {
      return toSnapshot(
        await request(zcodeProtocolMethods.modelJailbreakClearBuiltinOverride, { templateId }),
      );
    },
  };
}
