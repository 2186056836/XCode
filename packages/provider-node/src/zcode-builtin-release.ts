import { z } from "zod";
import {
  ModelConfigRules,
  parseZCodeBuiltinModelConfigRules,
  parseZCodeBuiltinProviderConfigRules,
  type ModelConfigRule,
  type ProviderConfigMap,
  type ProviderTemplateMap,
} from "@zcode/provider";

export const ZCODE_BUILTIN_RELEASE_SCHEMA_VERSION = 1 as const;
const RETIRED_ZAPI_PROVIDER_ID = "builtin:zapi";

export interface ZCodeBuiltinConfigContent {
  readonly providers: ProviderConfigMap;
  readonly providerTemplates: ProviderTemplateMap;
  readonly modelConfigRules: ModelConfigRules;
}

export interface ZCodeBuiltinRelease {
  readonly schemaVersion: typeof ZCODE_BUILTIN_RELEASE_SCHEMA_VERSION;
  readonly revision: number;
  readonly config: ZCodeBuiltinConfigContent;
}

const releaseSchema = z
  .object({
    schemaVersion: z.literal(ZCODE_BUILTIN_RELEASE_SCHEMA_VERSION),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    config: z
      .object({
        providerConfigRules: z.unknown(),
        modelConfigRules: z.unknown(),
      })
      .strict(),
  })
  .strict();

export function decodeZCodeBuiltinRelease(input: unknown): ZCodeBuiltinRelease {
  const parsed = releaseSchema.parse(input);
  const { providers, providerTemplates } = parseZCodeBuiltinProviderConfigRules(
    parsed.config.providerConfigRules,
  );
  // ZAPI 已退出产品，旧 Remote Release 或 LKG 不能在 Renderer 静态入口删除后
  // 又通过目标 Host Registry 将它重新发布。拒绝整份不兼容 Release，让 Source 回落到兼容候选。
  if (providers.has(RETIRED_ZAPI_PROVIDER_ID)) {
    throw new Error(`XCode Built-in Release 包含已退出的 Provider: ${RETIRED_ZAPI_PROVIDER_ID}`);
  }
  return Object.freeze({
    schemaVersion: ZCODE_BUILTIN_RELEASE_SCHEMA_VERSION,
    revision: parsed.revision,
    config: Object.freeze({
      providers,
      providerTemplates,
      modelConfigRules: parseZCodeBuiltinModelConfigRules(parsed.config.modelConfigRules),
    }),
  });
}

/**
 * Fork 专有 API 协议的模型规则必须跨远端刷新保留。
 *
 * 远端 Release 只认识官方协议，`modelApiRules` 里没有 MMSP；如果刷新时整份以远端为准，
 * 用户已有的 mmsp 供应商会瞬间变成「模型不可用」。这里只补回远端没有覆盖的 fork 协议，
 * 官方已删除的规则不做回填。
 */
const FORK_MODEL_API_TYPES: ReadonlySet<string> = new Set(["mmsp"]);

type ModelApiConfigRule = Extract<ModelConfigRule, { type: "model-api" }>;

function isForkModelApiRule(rule: ModelConfigRule): rule is ModelApiConfigRule {
  return (
    rule.type === "model-api" &&
    typeof rule.apiTypeMatch === "string" &&
    FORK_MODEL_API_TYPES.has(rule.apiTypeMatch)
  );
}

function retainForkModelApiRules(
  bundled: ModelConfigRules,
  release: ModelConfigRules,
): ModelConfigRules {
  const remoteRules = release.rules();
  const retained = bundled
    .rules()
    .filter(isForkModelApiRule)
    .filter(
      (forkRule) =>
        !remoteRules.some(
          (rule) => rule.type === "model-api" && rule.apiTypeMatch === forkRule.apiTypeMatch,
        ),
    );
  return retained.length === 0
    ? release
    : new ModelConfigRules([...remoteRules, ...retained]);
}

/**
 * 用本地 Bundled 补齐远端 Release 缺失的 Provider。
 *
 * 远端 CDN 只发布官方供应商；XCode fork 自带的 `free:*` / `other:*`（OpenCode Free、
 * Kilo Free、冇名AI、Qoder、CodeBuddy）只存在于本地 Bundled。远端 revision 一旦超过
 * 本地（上游 4.x 已到 48，本地 44），裸替换会把这几族供应商整族删掉——模型设置里
 * 免费供应商连同「供应商绑定出口」入口一起消失。
 *
 * 合并做「远端优先、本地补缺」：同名供应商仍按字段取远端值，本地独有的供应商原样
 * 保留；Template 与 Model Rules 以远端为准，只回填 fork 专有协议（如 mmsp）的 API
 * 规则，避免把上游已删除的模型规则重新塞回去。
 */
export function retainBundledProviders(
  bundled: ZCodeBuiltinRelease,
  release: ZCodeBuiltinRelease,
): ZCodeBuiltinRelease {
  const missing = bundled.config.providers
    .keys()
    .filter((providerId) => !release.config.providers.has(providerId));
  const modelConfigRules = retainForkModelApiRules(
    bundled.config.modelConfigRules,
    release.config.modelConfigRules,
  );
  if (missing.length === 0 && modelConfigRules === release.config.modelConfigRules) return release;
  return Object.freeze({
    schemaVersion: release.schemaVersion,
    revision: release.revision,
    config: Object.freeze({
      providers:
        missing.length === 0
          ? release.config.providers
          : bundled.config.providers.overlay(release.config.providers),
      providerTemplates: release.config.providerTemplates,
      modelConfigRules,
    }),
  });
}

export function encodeZCodeBuiltinRelease(release: ZCodeBuiltinRelease): object {
  return {
    schemaVersion: ZCODE_BUILTIN_RELEASE_SCHEMA_VERSION,
    revision: release.revision,
    config: {
      providerConfigRules: {
        templateRules: release.config.providerTemplates.toJSON(),
        providerRules: release.config.providers.toJSON(),
      },
      modelConfigRules: release.config.modelConfigRules.toZCodeBuiltinJSON(),
    },
  };
}

export function serializeZCodeBuiltinRelease(release: ZCodeBuiltinRelease): string {
  return JSON.stringify(encodeZCodeBuiltinRelease(release));
}
