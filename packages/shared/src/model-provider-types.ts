/* eslint-disable max-lines -- 模型供应商 schema、迁移和运行时投影 helper 需要共享同一套类型边界，暂时集中在单文件避免契约分散。 */
export const BUILTIN_PROVIDER_TEMPLATE_IDS = {
  zai: "zai-api",
  bigmodel: "bigmodel-api",
} as const;

/**
 * Z.ai / BigModel 官方模板（含 Coding Plan 与标准 API）；顺序即模板选择页的展示顺序。
 * 用户由这些模板创建的 Provider 视为官方来源，供草稿模型迁移判定。
 */
export const OFFICIAL_PROVIDER_TEMPLATE_IDS: readonly string[] = [
  BUILTIN_PROVIDER_TEMPLATE_IDS.bigmodel,
  BUILTIN_PROVIDER_TEMPLATE_IDS.zai,
  "bigmodel-standard-api",
  "zai-standard-api",
];

export const BUILTIN_MODEL_PROVIDER_IDS = {
  zaiIndividualCodingPlan: "account:zai-individual-coding-plan",
  zaiTeamCodingPlan: "account:zai-team-coding-plan",
  zaiStartPlan: "account:zai-start-plan",
  bigmodelIndividualCodingPlan: "account:bigmodel-individual-coding-plan",
  bigmodelTeamCodingPlan: "account:bigmodel-team-coding-plan",
  bigmodelStartPlan: "account:bigmodel-start-plan",
} as const;

export type BuiltinOAuthProviderId = keyof typeof BUILTIN_MODEL_PROVIDER_IDS;

export type BuiltinModelProviderId = (typeof BUILTIN_MODEL_PROVIDER_IDS)[BuiltinOAuthProviderId];

export function isBuiltinModelProviderId(id: string): id is BuiltinModelProviderId {
  return (
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiTeamCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan
  );
}

export function isZaiCodingPlanProviderId(id: string): boolean {
  return (
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiTeamCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan
  );
}

export function isBigModelStartPlanProviderId(id: string): boolean {
  return id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan;
}

export function isStartPlanModelProviderId(id: string): boolean {
  return (
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan
  );
}

/**
 * 个人版 Coding Plan（不含 Start Plan 与 Team Plan）。
 * Start Plan 用 disconnected 展示领取/付费卡，Team Plan 有独立文案，
 * "服务端明确无权益"只对个人版需要区分成"未开通"。
 */
export function isIndividualCodingPlanModelProviderId(id: string): boolean {
  return (
    id === BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan
  );
}

export function isCodingPlanModelProviderId(id: string): boolean {
  return (
    isZaiCodingPlanProviderId(id) ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan ||
    id === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan
  );
}

/** 一个正式 Model 的连通性测试结果。 */
export type ModelConnectivityResult =
  | { readonly success: true }
  | {
      readonly success: false;
      readonly error: {
        readonly message: string;
        /** 设置连接测试边界已确认的资格失败；其他执行错误保留原消息。 */
        readonly code?: "provider-unavailable" | "model-unavailable";
      };
    };

/**
 * XCode fork：从自定义供应商上游拉取模型列表的结果（GET {baseUrl}/models）。
 * 成功时 models 为去重后的模型 ID 列表（可能为空数组）；失败时按边界分类错误码。
 */
export interface UpstreamModelEntry {
  readonly id: string;
  /** 上游模型信息自带的上下文窗口（token）；缺失时继承系统默认规则。 */
  readonly contextWindow?: number;
  /** 上游模型信息自带的最大输出上限（token）；缺失时继承系统默认规则。 */
  readonly maxOutputTokens?: number;
  /**
   * XCode fork：上游给的可读名（Qoder 的 `qmodel_38max` → "Qwen3.8-Max"）。
   * 仅用于展示，随导入写入 provider overlay 的模型元数据表；请求上游始终发 `id`。
   */
  readonly displayName?: string;
  /** XCode fork：上游相对倍率（Qoder 的 `price_factor`，0 表示免费）。仅用于展示。 */
  readonly priceFactor?: number;
  /** XCode fork：上下文档位（Qoder 的 context_config，升序）；contextWindow 即取其中最大档。 */
  readonly contextTiers?: ReadonlyArray<{ readonly name: string; readonly tokenCount: number }>;
  /**
   * XCode fork：思考强度档位（Qoder 的 thinking_config.enabled.efforts 键）。
   * 导入时写进模型的思考强度选项，聊天里即可选上游支持的档位。
   */
  readonly thinkingEfforts?: ReadonlyArray<string>;
  /** XCode fork：默认思考强度档位。 */
  readonly thinkingDefault?: string;
}

export type UpstreamModelListResult =
  | {
      readonly success: true;
      readonly models: readonly string[];
      /** 与 models 对齐的上游元数据（仅当响应携带时给出）；XCode fork。 */
      readonly entries?: readonly UpstreamModelEntry[];
    }
  | {
      readonly success: false;
      readonly error: {
        readonly message: string;
        readonly code?:
          | "provider-unavailable"
          | "endpoint-unavailable"
          | "auth"
          | "network"
          | "timeout"
          | "server"
          | "invalid-response";
      };
    };
