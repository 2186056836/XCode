import type { ProviderProxyBinding, RequestVerificationReason } from "@zcode/shared";
import type {
  OAuthAccountMaterial,
  OAuthCredentialRepo,
} from "../oauth/repo/oauthCredentialRepo.js";
import { createHash } from "node:crypto";
import {
  BIGMODEL_PROVIDER_ID,
  type OAuthProviderId,
  type ProviderFamilyDomain,
  type ProjectAccessTokenMaterial,
  type ZCodeAccountAccess,
  type ZCodeProviderAccountAccess,
  ZAI_PROVIDER_ID,
} from "@zcode/shared";

export interface AccountRequestAuthMaterial {
  /** 私有传输字段兼容旧命名；套餐 OAuth 实际传入短期 Project Token。 */
  apiKey?: string;
  apiKeyId?: string;
  headers?: Record<string, string>;
  accountScope?: string;
  /** 账号轮询：本次选中的连接（账号）id。 */
  connectionId?: string;
  /** 账号轮询的失败换号策略；缺席 = 不换号（默认）。 */
  accountFailover?: {
    enabled: boolean;
    statusCodes: number[];
    providerCodes?: string[];
    /** Key 池：5xx 与网络类瞬时失败也换号。 */
    transient?: boolean;
  };
  /** 本次请求命中的账号显示名；「使用详情」按它区分多账号供应商。 */
  accountDisplayName?: string;
  /** 本次请求的出口代理池 id 与显示名；未绑定时缺席（跟随全局）。 */
  proxyPoolId?: string;
  proxyDisplayName?: string;
  /** 私有请求绑定快照；null 明确解绑，省略兼容没有代理池服务的 Host。 */
  proxyBinding?: ProviderProxyBinding | null;
  /**
   * XCode fork：Host 下发的官方 UA（官方平台最新版本）。只供官方网关的模型请求使用，
   * 不进 headers——账号材料的 headers 会带自定义 UA，两者由 adapter 分拣。
   */
  sourceUserAgent?: string;
}

export interface AccountRequestAuthInput {
  providerId: string;
  modelId?: string;
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  expectedAccountScope?: string;
  rejectedProjectTokenFingerprint?: string;
  reason: RequestVerificationReason | "off-peak" | "usage";
  /**
   * 账号轮询选中的连接（账号），形如 `${provider}:${identity}`（与 oauthCredentialRepo 的
   * accountRefFromParts 同构）。**缺省表示「当前激活账号」**，即改造前的行为。
   *
   * 传入时，本服务会改用该账号自己的 OAuth 凭据与身份去解析材料，而不是读激活账号的镜像 key。
   */
  accountRef?: string;
  /**
   * 账号族的失败换号策略（由轮询服务随选号下发）。
   *
   * 账号族（zai / bigmodel）与 api-key 型供应商走不同分支：调用方这里拿到的是
   * `accountRef` 而不是完整 selection，所以策略必须显式透传；漏传会让 adapter
   * 永远收不到 `accountFailover`，UI 上的开关对账号族完全无效。
   */
  accountFailover?: {
    enabled: boolean;
    statusCodes: number[];
    providerCodes?: string[];
    /** Key 池：5xx 与网络类瞬时失败也换号。 */
    transient?: boolean;
  };
}

export interface AccountAccessIdentityInput {
  providerId: string;
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
}

export class AccountRequestCredentialUnavailableError extends Error {
  constructor(readonly providerId: string) {
    super(`Account request credential is unavailable: ${providerId}`);
    this.name = "AccountRequestCredentialUnavailableError";
  }
}

export interface AccountRequestAuthResolver {
  resolveAccessCurrent(access: ZCodeProviderAccountAccess): Promise<ZCodeAccountAccess | null>;
  resolveCurrent(input: AccountRequestAuthInput): Promise<AccountRequestAuthMaterial>;
  assertCurrent(input: AccountAccessIdentityInput): Promise<void>;
}

interface AccountProviderRequestAuthServiceOptions {
  resolveCurrentAccountAccess(
    access: ZCodeProviderAccountAccess,
    accountIdentity?: string,
  ): Promise<ZCodeAccountAccess | null>;
  loadOAuthTokenSet(
    providerId: OAuthProviderId,
    accountRef?: string,
  ): Promise<{
    accessToken?: string | null;
    zcodeJwtToken?: string | null;
    sessionRevision?: string | null;
    accountIdentity?: string;
    zcodeUserId?: string;
    connectionId?: string;
  } | null>;
  /** source/device 头必须与本次凭据使用同一个账号。 */
  buildAccountHeaders?(accountRef: string): Record<string, string>;
  /** 账号显示名（user_info.displayName）；「使用详情」按它区分具体账号。缺省不填显示名。 */
  loadAccountDisplayName?(accountRef: string): Promise<string | null>;
  /** Start 只用共享 XCode JWT；不经过付费套餐的家族 token set。 */
  loadStartPlanXcodeJwt(family: ProviderFamilyDomain): Promise<string | null>;
  loadIndividualPlanMaterial(
    providerId: string,
    family: ProviderFamilyDomain,
    /** 该账号的 user_info.id；缺省时由实现方按「当前激活账号」解析。 */
    accountIdentity: string | undefined,
    rejectedProjectTokenFingerprint?: string,
  ): Promise<ProjectAccessTokenMaterial | null>;
  resolveTeamPlanMaterial(
    access: Extract<ZCodeAccountAccess, { planKind: "team-coding-plan" }>,
    rejectedProjectTokenFingerprint?: string,
    accountIdentity?: string,
  ): Promise<ProjectAccessTokenMaterial | null>;
}

class AccountProviderRequestAuthService implements AccountRequestAuthResolver {
  readonly #options: AccountProviderRequestAuthServiceOptions;

  constructor(options: AccountProviderRequestAuthServiceOptions) {
    this.#options = options;
  }

  resolveAccessCurrent(access: ZCodeProviderAccountAccess): Promise<ZCodeAccountAccess | null> {
    return this.#options.resolveCurrentAccountAccess(access);
  }

  async resolveCurrent(input: AccountRequestAuthInput): Promise<AccountRequestAuthMaterial> {
    const providerId = input.providerId.trim();
    const accountRef = input.accountRef?.trim() || undefined;
    if (input.accountRef !== undefined && !accountRef)
      throw new AccountRequestCredentialUnavailableError(providerId);
    const family =
      "mode" in input.accountAccess ? input.accountAccess.accountType : input.accountAccess.family;
    const accountIdentity = accountIdentityFromRef(accountRef, family);
    const access = await this.#resolveAccess(input.accountAccess, accountIdentity);
    if (!access) throw new AccountRequestCredentialUnavailableError(providerId);
    const login = await this.#options.loadOAuthTokenSet(
      resolveOAuthProviderId(access.family),
      accountRef,
    );
    // 显式选号不能退回激活账号；凭据及 user_info 必须共同证明本次账号身份。
    if (!login || (accountIdentity && login.accountIdentity !== accountIdentity))
      throw new AccountRequestCredentialUnavailableError(providerId);
    const connectionId = accountRef ?? login.connectionId;
    const headers = connectionId ? this.#options.buildAccountHeaders?.(connectionId) : undefined;

    // 「使用详情」与凭据、出口使用同一个账号；显示名缺失不影响鉴权。
    const accountDisplayName = await (async () => {
      try {
        return (
          (connectionId && (await this.#options.loadAccountDisplayName?.(connectionId))) ||
          undefined
        );
      } catch {
        return undefined;
      }
    })();

    if (access.planKind === "start-plan") {
      return {
        apiKey: requireApiKey(login.zcodeJwtToken, providerId),
        ...(connectionId ? { connectionId } : {}),
        ...(headers ? { headers } : {}),
        ...(accountDisplayName ? { accountDisplayName } : {}),
        ...(input.accountFailover ? { accountFailover: input.accountFailover } : {}),
      };
    }

    const scoped = input.reason !== "usage" || input.expectedAccountScope !== undefined;
    if (input.rejectedProjectTokenFingerprint && !input.expectedAccountScope)
      throw new Error("project_token_scope_invalidated");
    const accountScope = await this.#scope(access, accountRef, login);
    if (input.expectedAccountScope !== undefined && input.expectedAccountScope !== accountScope)
      throw new Error("project_token_scope_invalidated");
    const material =
      access.planKind === "individual-coding-plan"
        ? await this.#options.loadIndividualPlanMaterial(
            providerId,
            access.family,
            accountIdentity,
            input.rejectedProjectTokenFingerprint,
          )
        : await this.#options.resolveTeamPlanMaterial(
            access,
            input.rejectedProjectTokenFingerprint,
            accountIdentity,
          );
    // 换证 IO 前后校验原请求身份，usage 也不能把新账号凭据标记为旧账号出口。
    const latest = await this.#resolveAccess(input.accountAccess, accountIdentity);
    if (!latest || accountScope !== (await this.#scope(latest, accountRef)))
      throw new Error("project_token_scope_invalidated");
    return {
      apiKey: requireApiKey(material?.token, providerId),
      apiKeyId: material?.apiKeyId,
      ...(scoped ? { accountScope } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(headers ? { headers } : {}),
      ...(accountDisplayName ? { accountDisplayName } : {}),
      ...(input.accountFailover ? { accountFailover: input.accountFailover } : {}),
    };
  }

  async #scope(
    access: ZCodeAccountAccess,
    accountRef?: string,
    snapshot?: Awaited<ReturnType<AccountProviderRequestAuthServiceOptions["loadOAuthTokenSet"]>>,
  ): Promise<string> {
    const login =
      snapshot ??
      (await this.#options.loadOAuthTokenSet(resolveOAuthProviderId(access.family), accountRef));
    if (!login?.accessToken?.trim())
      throw new AccountRequestCredentialUnavailableError(access.family);
    // Bug 原因（ZCT-2124505410504851456 等）：作用域曾包含关联 BigModel access token 和
    // session_revision。手机配对、桌面启动等会调用 refreshAccountProfile 补关联，同一账号的
    // token 轮换后 commitSession 会同时改写这两项，运行中的闲时任务被误判为换了账号，报
    // project_token_scope_invalidated 且不可重试。作用域只取稳定身份：登录生命周期由 ZCode JWT
    // 表示（重新登录必定换新 JWT），账号由 accountIdentity / zcodeUserId 表示；PAT 每次按当前
    // access token 重新签发，不需要把它放进作用域。
    return createHash("sha256")
      .update(
        JSON.stringify([
          access.family,
          access.planKind,
          access.planKind === "team-coding-plan"
            ? [access.organizationId, access.projectId, access.productId]
            : null,
          login.zcodeJwtToken?.trim() ?? null,
          login.accountIdentity ?? null,
          login.zcodeUserId ?? null,
        ]),
      )
      .digest("hex");
  }

  async assertCurrent(input: AccountAccessIdentityInput): Promise<void> {
    if (!(await this.#resolveAccess(input.accountAccess))) {
      throw new AccountRequestCredentialUnavailableError(input.providerId);
    }
  }

  #resolveAccess(
    access: ZCodeProviderAccountAccess | ZCodeAccountAccess,
    accountIdentity?: string,
  ): Promise<ZCodeAccountAccess | null> {
    return "mode" in access
      ? this.#options.resolveCurrentAccountAccess(access, accountIdentity)
      : Promise.resolve(access);
  }
}

/** 只切第一个冒号；显式无效/跨家族引用必须拒绝，不能按缺省账号处理。 */
function accountIdentityFromRef(
  accountRef: string | undefined,
  family: ProviderFamilyDomain,
): string | undefined {
  if (!accountRef) return undefined;
  const prefix = `${resolveOAuthProviderId(family)}:`;
  const identity = accountRef.startsWith(prefix) ? accountRef.slice(prefix.length) : "";
  if (!identity.trim()) throw new AccountRequestCredentialUnavailableError(family);
  return identity;
}

/** 请求期读取唯一账号的 token/user_info；不读取或修补激活账号镜像。 */
export async function loadAccountRequestOAuthMaterial(
  repo: Pick<
    OAuthCredentialRepo,
    "loadFamilyMaterial" | "loadTokenSetForAccount" | "loadUserProfileForAccount"
  >,
  family: ProviderFamilyDomain,
  accountRef?: string,
): Promise<OAuthAccountMaterial | null> {
  if (accountRef === undefined) return repo.loadFamilyMaterial(family);
  const identity = accountIdentityFromRef(accountRef, family);
  if (!identity) return null;
  const [tokens, profile] = await Promise.all([
    repo.loadTokenSetForAccount(accountRef),
    repo.loadUserProfileForAccount(accountRef),
  ]);
  // 仅有 token 或列表条目不足以确认身份；B 缺少 user_info 时不得借用 A。
  if (!tokens?.accessToken?.trim() || !profile || profile.id !== identity) return null;
  return {
    family,
    loginProvider: resolveOAuthProviderId(family),
    accountIdentity: profile.id,
    zcodeUserId: profile.id,
    accessToken: tokens.accessToken,
    zcodeJwtToken: tokens.zcodeJwtToken ?? null,
    // 激活账号的全局 revision 与 B 无关；B 的 token/user_info 已参与 scope 校验。
    sessionRevision: null,
  };
}

function resolveOAuthProviderId(family: ProviderFamilyDomain): OAuthProviderId {
  return family === "zai" ? ZAI_PROVIDER_ID : BIGMODEL_PROVIDER_ID;
}

function requireApiKey(value: string | null | undefined, providerId: string): string {
  const normalized = value?.trim() ?? "";
  if (!normalized) {
    throw new AccountRequestCredentialUnavailableError(providerId);
  }
  return normalized;
}

export function createAccountProviderRequestAuthService(
  options: AccountProviderRequestAuthServiceOptions,
): AccountProviderRequestAuthService {
  return new AccountProviderRequestAuthService(options);
}
