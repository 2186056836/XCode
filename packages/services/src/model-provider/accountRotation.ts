/**
 * 账号轮询（account rotation）—— 对齐 9router `src/sse/services/auth.js` 的语义。
 *
 * 9router 的规则（逐条复刻）：
 * - 策略只有两种：`fill-first`（默认，按 priority 取第一条）与 `round-robin`；
 * - round-robin 带 sticky：同一账号连续使用 `stickyRoundRobinLimit` 次（默认 3）
 *   后才切到下一条，切走时选**最久未使用**的账号；
 * - 状态是连接级的 `lastUsedAt` + `consecutiveUseCount`，持久化在账号记录上；
 * - 失败写**按模型**的锁（`modelLock_<model>`），下次选择跳过锁定账号；
 * - 选择函数上锁串行执行，避免并发请求把同一账号算两次。
 *
 * XCode 的落点：host 侧服务（唯一能看到全部账号与凭据的地方），通过
 * `refreshRuntimeHeadersBeforeAttempt` 反向 RPC 在每次物理请求前被调用；
 * adapter 在账号级失败后把失败连接放进 `excludedConnectionIds` 再来一次。
 *
 * 状态不写 provider_config.json（那会同步给每个 agent 进程且被其他窗口 watch），
 * 也不走 credentials.json（每次 save 都是整文件加密重写 + 广播），用专用小 JSON 文件。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ACCOUNT_ROTATION_FAILOVER_STATUS,
  ACCOUNT_ROTATION_FAILOVER_QUOTA_PROVIDER_CODES,
  resolveModelProviderFamilyIdByProviderId,
  type AccountRotationFailoverProviderCode,
  type AccountRotationFailoverStatus,
  type ModelProviderFamilyId,
} from "@zcode/shared";

export { ACCOUNT_ROTATION_FAILOVER_STATUS, type AccountRotationFailoverStatus };

export type AccountRotationStrategy = "fill-first" | "round-robin";

/**
 * 有「连接（账号）」概念、因而可做轮询的请求画像。
 *
 * - `qoder` / `codebuddy`：api-key 型多账号供应商，账号表在 provider facade 里；
 * - `api-key`：XCode fork 通用 API Key 池（provider overlay 的 access.apiKeys），
 *   候选与轮询策略都由供应商配置直接给出，不走独立轮询设置；
 * - `zai` / `bigmodel`：Coding Plan 的 OAuth 账号族，账号表在 oauthCredentialRepo 里。
 *   一个 family 下有 start-plan / individual / team 等多个 provider，共享同一份账号表。
 */
export type AccountRotationProfile = "qoder" | "codebuddy" | "api-key" | ModelProviderFamilyId;

export interface AccountRotationSettings {
  strategy: AccountRotationStrategy;
  /** round-robin 的粘性次数；fill-first 忽略。 */
  stickyLimit: number;
  /**
   * 失败时是否换号。默认 false：请求出错（含 429）**不切账号**，直接报错。
   *
   * 存在的原因：Qoder / CodeBuddy 的账号是用户自己导入的一批身份，静默换号会让
   * 「刚才那条 429 是谁的」无从追查，也会在用户只想用某一个号时偷偷消耗别的号。
   * 打开后只对账号级失败生效（见 `onFailure`）。
   */
  failoverOnError: boolean;
  /**
   * 打开 failover 后，哪些状态码才换号。默认只有 429（限流），
   * 401/402/403 默认不换——那三类通常说明凭据/额度本身有问题，换号只是把
   * 同一个错误在别的账号上重演一遍，还会污染账号池的可用性判断。
   *
   * 仅对 HTTP 状态码型供应商（Qoder / CodeBuddy）生效；zai / bigmodel 账号族
   * 上游把业务错误包在 HTTP 200 里，这条白名单对它们天然失明，见 failoverProviderCodes。
   */
  failoverStatusCodes: AccountRotationFailoverStatus[];
  /**
   * 打开 failover 后，哪些 provider 业务码才换号。zai / bigmodel 账号族专用：
   * 上游业务错误（HTTP 200 + providerCode）里只有**额度耗尽 1005** 值得换号——
   * 额度按账号隔离，别的号还有额度；其余错误（并发/鉴权/限流）换号只是重演，应走重试。
   */
  failoverProviderCodes: AccountRotationFailoverProviderCode[];
}

export const DEFAULT_ACCOUNT_ROTATION_SETTINGS: AccountRotationSettings = {
  strategy: "fill-first",
  stickyLimit: 3,
  failoverOnError: false,
  failoverStatusCodes: [429],
  failoverProviderCodes: [],
};

/**
 * 通用 API Key 池的默认策略：既然是「一池 Key 轮着用」，默认就该是
 * round-robin（每次请求换一个），且对 429 / 401 / 402 / 403 换 Key——
 * Key 池里混着失效/限流的 Key 是常态，静默换下一把比直接把错误抛给用户更有用。
 *
 * 换 Key 这一项目前固定开启、不在 Key 池界面渲染（界面只管策略与粘性次数）。
 */
export const DEFAULT_API_KEY_ROTATION_SETTINGS: AccountRotationSettings = {
  strategy: "round-robin",
  stickyLimit: 1,
  failoverOnError: true,
  failoverStatusCodes: [429, 401, 402, 403],
  failoverProviderCodes: [],
};

export function normalizeApiKeyRotationSettings(value: unknown): AccountRotationSettings {
  const stored =
    value && typeof value === "object" && !Array.isArray(value)
      ? normalizeAccountRotationSettings(value)
      : undefined;
  return {
    strategy: stored?.strategy ?? DEFAULT_API_KEY_ROTATION_SETTINGS.strategy,
    stickyLimit: stored?.stickyLimit ?? DEFAULT_API_KEY_ROTATION_SETTINGS.stickyLimit,
    // 失败换 Key 不可关闭，一律按完整白名单开启。早期界面允许关掉或只勾部分状态码，
    // 那些存量值不再生效：界面已经没有入口把它改回来，沿用会让「以为开着」的池子
    // 静默不换。
    failoverOnError: true,
    failoverStatusCodes: [...DEFAULT_API_KEY_ROTATION_SETTINGS.failoverStatusCodes],
    failoverProviderCodes: [],
  };
}

const MIN_STICKY_LIMIT = 1;
const MAX_STICKY_LIMIT = 20;

export interface AccountRotationCandidate {
  id: string;
  displayName?: string;
  /** 该连接当前可用的 Bearer / JWT。 */
  accessToken: string;
  /** Qoder 设备指纹；CodeBuddy 不需要。 */
  machineId?: string;
  /** 用户当前选中的账号（fill-first 的优先项）。 */
  active: boolean;
}

/** Key 池候选的来源：api-key 型 access 里用得到的字段（结构兼容 provider 的 access 对象）。 */
export interface ApiKeyPoolAccess {
  /** 「API Key」栏：默认 Key，agent 静态兜底 / 拉模型 / 连通性测试用的那一把。 */
  readonly apiKey?: string | null;
  readonly apiKeys?: readonly {
    readonly id: string;
    readonly label?: string;
    readonly key: string;
  }[] | null;
}

/** 「API Key」栏的 Key 不在池里时，它作为候选使用的 id（与池内条目 id 撞上时顺延）。 */
const API_KEY_FIELD_CANDIDATE_ID = "api-key";
/** 该候选没有备注栏；账号列表与「使用详情」统一显示这个名字，否则会露出内部 id。 */
const API_KEY_FIELD_CANDIDATE_DISPLAY_NAME = "API Key";

/**
 * XCode fork：通用 API Key 池的轮询候选。
 *
 * - 池内非空 Key 逐条成候选；
 * - 「API Key」栏的 Key 不在池里时排最前、作为默认候选一起轮询：两处都填是用户的明确
 *   意愿，不该因为开了池就被静默忽略；
 * - 默认标记（fill-first 的首位）是与「API Key」栏相等的那条；栏位空着时池内第一条当默认；
 * - 池里一把可用 Key 都没有返回 undefined：该供应商不走轮询，行为与单 Key 完全一致。
 */
export function buildApiKeyRotationCandidates(
  access: ApiKeyPoolAccess,
): AccountRotationCandidate[] | undefined {
  const pool = (access.apiKeys ?? []).filter((entry) => entry.key.trim().length > 0);
  if (pool.length === 0) return undefined;
  const defaultKey = (access.apiKey ?? "").trim();
  const candidates: AccountRotationCandidate[] = [];
  if (defaultKey.length > 0 && !pool.some((entry) => entry.key.trim() === defaultKey)) {
    const poolIds = new Set(pool.map((entry) => entry.id));
    let id = API_KEY_FIELD_CANDIDATE_ID;
    for (let n = 2; poolIds.has(id); n += 1) {
      id = `${API_KEY_FIELD_CANDIDATE_ID}-${n}`;
    }
    candidates.push({
      id,
      displayName: API_KEY_FIELD_CANDIDATE_DISPLAY_NAME,
      accessToken: defaultKey,
      active: true,
    });
  }
  pool.forEach((entry, index) => {
    const key = entry.key.trim();
    candidates.push({
      id: entry.id,
      displayName: entry.label?.trim() || `Key ${index + 1}`,
      accessToken: key,
      // 未设置默认时第一个当默认。
      active: defaultKey.length > 0 ? key === defaultKey : index === 0,
    });
  });
  return candidates;
}

export interface AccountRotationSelection {
  connectionId: string;
  accessToken: string;
  machineId?: string;
  displayName?: string;
  requestProfile: AccountRotationProfile;
  /** 是否因本次调用发生了账号切换（诊断/日志用）。 */
  rotated: boolean;
  /** 选中候选是否为用户当前激活账号；失败换号重选到非激活账号时，调用方据此跟随切换登录态。 */
  active: boolean;
  /** 失败换号策略，随选号结果下发给 adapter；adapter 据此决定要不要重试。 */
  failover: {
    enabled: boolean;
    statusCodes: number[];
    providerCodes: string[];
    /** Key 池：5xx 与网络类瞬时失败也换号。 */
    transient?: boolean;
  };
}

export interface AccountRotationCandidateSource {
  /** 返回 undefined 表示该供应商不支持轮询。 */
  listCandidates(providerId: string): Promise<
    | {
        requestProfile: AccountRotationProfile;
        candidates: AccountRotationCandidate[];
        /**
         * 候选源自带的轮询设置（api-key 池：随 provider overlay 保存）。
         * 给出时优先于独立轮询设置文件；qoder / codebuddy / 账号族不传。
         */
        settings?: AccountRotationSettings;
      }
    | undefined
  >;
}

export interface AccountRotationStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
}

/**
 * 轮询状态/设置的落盘实现：**专用小 JSON 文件**，不写 credentials.json。
 *
 * credentialsService 每次 save 都是一次整文件加密 + 文件锁 + 全量重写，且会
 * `onDidMutate` 广播；账号轮询每个 attempt 都要更新 lastUsedAt，走加密通道会把
 * 一次普通对话放大成几十次全量重写。这里用明文小文件（不含任何秘密）+ 进程内缓存
 * + 500ms 合并写。崩溃丢最后半秒的计数是安全损失（只影响 sticky 顺序）。
 */
export function createJsonFileAccountRotationStore(filePath: string): AccountRotationStore {
  type Data = Record<string, string>;
  let cache: Data | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let scheduled = false;

  const loadAll = async (): Promise<Data> => {
    if (cache) return cache;
    try {
      const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
      cache =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Data)
          : {};
    } catch {
      cache = {};
    }
    return cache;
  };

  const flush = (): void => {
    if (scheduled) return;
    scheduled = true;
    const timer = setTimeout(() => {
      scheduled = false;
      writeChain = writeChain
        .then(async () => {
          const data = cache ?? {};
          await mkdir(dirname(filePath), { recursive: true });
          const temp = `${filePath}.tmp`;
          await writeFile(temp, JSON.stringify(data), "utf8");
          await rename(temp, filePath);
        })
        .catch(() => {
          // 轮询计数丢失只影响 sticky 顺序，不值得打断对话；下次选择会重建。
        });
    }, 500);
    // 调度器不保活进程（Node 的 Timeout 支持 unref）。
    (timer as { unref?: () => void }).unref?.();
  };

  return {
    async load(key) {
      return (await loadAll())[key] ?? null;
    },
    async save(key, value) {
      const data = await loadAll();
      data[key] = value;
      flush();
    },
  };
}

interface ConnectionUsage {
  lastUsedAt?: string;
  consecutiveUseCount?: number;
  /** XCode fork（Key 池）：429 指数退避的档位与最近一次失败时间；见 apiKeyPoolFailurePolicy。 */
  backoffLevel?: number;
  lastFailureAt?: string;
}

interface ProviderRotationState {
  connections: Record<string, ConnectionUsage>;
  /** modelId -> connectionId -> 锁定截止时间（epoch ms）。 */
  locks: Record<string, Record<string, number>>;
}

interface AccountRotationServiceDependencies {
  source: AccountRotationCandidateSource;
  store: AccountRotationStore;
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

export interface AccountRotationSelectInput {
  providerId: string;
  modelId: string;
  excludedConnectionIds?: readonly string[];
  lastFailure?: { statusCode?: number; providerErrorCode?: string; connectionId?: string };
}

export interface AccountRotationService {
  select(input: AccountRotationSelectInput): Promise<AccountRotationSelection | undefined>;
  getSettings(providerId: string): Promise<AccountRotationSettings>;
  saveSettings(providerId: string, settings: AccountRotationSettings): Promise<void>;
}

const SETTINGS_KEY_PREFIX = "account-rotation:settings:";
const STATE_KEY_PREFIX = "account-rotation:state:";

/**
 * 轮询设置与状态的键。
 *
 * zai / bigmodel 一个 family 下有 start-plan / individual / team 等多个 provider，它们**共享
 * 同一份 OAuth 账号表**：若按 providerId 分键，「选了轮询」会在每个套餐 provider 上各自维护
 * 一套游标与 sticky 计数，同一份账号被当成互不相干的两批来轮。因此 family 成员统一收敛到
 * family id。qoder / codebuddy 不是 family（`other:qoder` 与 `other:qoder-cn` 是两份独立账号
 * 表），继续按 providerId 分键，行为不变。
 */
function rotationKey(providerId: string): string {
  return resolveModelProviderFamilyIdByProviderId(providerId) ?? providerId;
}

/** 账号级失败后对该账号+模型的冷却；429 短、鉴权/额度类长。 */
function lockTtlMs(lastFailure: {
  statusCode?: number;
  providerErrorCode?: string;
}): number | undefined {
  switch (lastFailure.statusCode) {
    case 429:
      return 60_000;
    case 401:
    case 402:
    case 403:
      return 10 * 60_000;
    default:
      // 家族账号族的额度耗尽是 HTTP 200 + providerCode=1005，没有状态码可判；
      // 额度恢复以套餐周期计，锁长一点避免轮询反复撞同一个空额度账号。
      return lastFailure.providerErrorCode &&
        ACCOUNT_ROTATION_FAILOVER_QUOTA_PROVIDER_CODES.includes(
          lastFailure.providerErrorCode as AccountRotationFailoverProviderCode,
        )
        ? 10 * 60_000
        : undefined;
  }
}

function legacyLockPolicy(lastFailure: {
  statusCode?: number;
  providerErrorCode?: string;
}): { ttl?: number; backoffLevel?: number } {
  const ttl = lockTtlMs(lastFailure);
  return ttl === undefined ? {} : { ttl };
}

/**
 * XCode fork：通用 Key 池失败时换 Key 的状态码，对齐 9router 的状态码规则
 * （`open-sse/config/errorConfig.js` 的 ERROR_RULES）。404 也算：某个 Key 的套餐里
 * 没有这个模型时，换一把 Key 往往就能用。
 */
export const API_KEY_POOL_FAILOVER_STATUS_CODES: readonly number[] = [429, 401, 402, 403, 404];

/** 429 指数退避：2s、4s、8s … 封顶 5 分钟（与 9router 的 BACKOFF_CONFIG 同值）。 */
const RATE_LIMIT_BACKOFF_BASE_MS = 2_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MAX_LEVEL = 15;
/** 凭据 / 权限 / 资源本身的问题：冷却 2 分钟。 */
const CREDENTIAL_COOLDOWN_MS = 2 * 60_000;
/** 5xx 与网络类瞬时故障：冷却 30 秒。 */
const TRANSIENT_COOLDOWN_MS = 30_000;

/**
 * Key 池某把 Key 失败后的冷却，对齐 9router 的规则：
 * - 429：指数退避，连续被限流逐级加码。9router 在请求成功时把档位清零；这里没有成功回报，
 *   改用时间窗近似——上一次失败早于最长冷却时视为中间成功过，从头计；
 * - 401 / 402 / 403 / 404：冷却 2 分钟；
 * - 5xx 与没有 HTTP 状态码的网络类失败：冷却 30 秒（每把 Key 可以绑不同的代理，线路故障是
 *   Key 级的）；
 * - 其余 4xx：请求自身的问题，与 Key 无关，不冷却。
 */
export function apiKeyPoolFailurePolicy(
  lastFailure: { statusCode?: number },
  usage: ConnectionUsage | undefined,
  now: number,
): { ttl?: number; backoffLevel?: number } {
  const status = lastFailure.statusCode;
  if (status === 429) {
    const previousAt = usage?.lastFailureAt ? Date.parse(usage.lastFailureAt) : Number.NaN;
    const withinWindow = Number.isFinite(previousAt) && now - previousAt < RATE_LIMIT_BACKOFF_MAX_MS;
    const level = withinWindow
      ? Math.min((usage?.backoffLevel ?? 0) + 1, RATE_LIMIT_BACKOFF_MAX_LEVEL)
      : 1;
    return {
      ttl: Math.min(RATE_LIMIT_BACKOFF_BASE_MS * 2 ** (level - 1), RATE_LIMIT_BACKOFF_MAX_MS),
      backoffLevel: level,
    };
  }
  if (status === 401 || status === 402 || status === 403 || status === 404) {
    return { ttl: CREDENTIAL_COOLDOWN_MS };
  }
  if (status === undefined || status >= 500) {
    return { ttl: TRANSIENT_COOLDOWN_MS };
  }
  return {};
}

export function normalizeAccountRotationSettings(
  value: unknown,
): AccountRotationSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...DEFAULT_ACCOUNT_ROTATION_SETTINGS };
  }
  const raw = value as {
    strategy?: unknown;
    stickyLimit?: unknown;
    failoverOnError?: unknown;
    failoverStatusCodes?: unknown;
    failoverProviderCodes?: unknown;
  };
  const strategy =
    raw.strategy === "round-robin" || raw.strategy === "fill-first"
      ? raw.strategy
      : DEFAULT_ACCOUNT_ROTATION_SETTINGS.strategy;
  const parsedSticky =
    typeof raw.stickyLimit === "number" && Number.isFinite(raw.stickyLimit)
      ? Math.round(raw.stickyLimit)
      : DEFAULT_ACCOUNT_ROTATION_SETTINGS.stickyLimit;
  const failoverOnError = raw.failoverOnError === true;
  const parsedCodes = Array.isArray(raw.failoverStatusCodes)
    ? raw.failoverStatusCodes.filter(
        (code): code is AccountRotationFailoverStatus =>
          typeof code === "number" &&
          (ACCOUNT_ROTATION_FAILOVER_STATUS as readonly number[]).includes(code),
      )
    : [];
  // 空集合回落默认 [429]：打开 failover 却没勾任何状态码，等于静默关闭，
  // 而用户在 UI 上看到的是「已开启」——这种半开状态必须避免。
  const failoverStatusCodes = parsedCodes.length
    ? [...new Set(parsedCodes)].sort((a, b) => a - b)
    : [...DEFAULT_ACCOUNT_ROTATION_SETTINGS.failoverStatusCodes];
  // 业务码不回落：家族账号的「额度耗尽换号」是显式开关（UI 勾选时连 failoverOnError
  // 一起写），空集合就是「未开启业务码换号」，不是半开状态。未知码直接丢弃，避免
  // 上游改码表后旧设置里的死值参与匹配。
  const failoverProviderCodes = Array.isArray(raw.failoverProviderCodes)
    ? [
        ...new Set(
          raw.failoverProviderCodes.filter(
            (code): code is AccountRotationFailoverProviderCode =>
              typeof code === "string" &&
              (ACCOUNT_ROTATION_FAILOVER_QUOTA_PROVIDER_CODES as readonly string[]).includes(code),
          ),
        ),
      ]
    : [...DEFAULT_ACCOUNT_ROTATION_SETTINGS.failoverProviderCodes];
  return {
    strategy,
    stickyLimit: Math.min(MAX_STICKY_LIMIT, Math.max(MIN_STICKY_LIMIT, parsedSticky)),
    failoverOnError,
    failoverStatusCodes,
    failoverProviderCodes,
  };
}

function readState(json: string | null): ProviderRotationState {
  if (!json) return { connections: {}, locks: {} };
  try {
    const parsed = JSON.parse(json) as Partial<ProviderRotationState>;
    return {
      connections:
        parsed.connections && typeof parsed.connections === "object" ? parsed.connections : {},
      locks: parsed.locks && typeof parsed.locks === "object" ? parsed.locks : {},
    };
  } catch {
    return { connections: {}, locks: {} };
  }
}

function isLocked(state: ProviderRotationState, modelId: string, connectionId: string, now: number) {
  const until = state.locks[modelId]?.[connectionId];
  return typeof until === "number" && until > now;
}

function lastUsedMs(usage: ConnectionUsage | undefined): number {
  const parsed = usage?.lastUsedAt ? Date.parse(usage.lastUsedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 纯选择函数（导出供单测）：给定候选、策略、状态，返回本次选中的连接。
 *
 * 与 9router 的 `getProviderCredentials` 同序：
 * 1. 过滤 excluded / 模型锁；
 * 2. fill-first → 候选顺序第一条（调用方已把 active 排在最前）；
 * 3. round-robin → 当前账号未达 stickyLimit 就继续用；否则取最久未使用。
 */
export function pickAccountForRotation(input: {
  candidates: readonly AccountRotationCandidate[];
  settings: AccountRotationSettings;
  state: ProviderRotationState;
  modelId: string;
  excludedConnectionIds?: readonly string[];
  now: number;
}):
  | { candidate: AccountRotationCandidate; consecutiveUseCount: number; rotated: boolean }
  | undefined {
  const excluded = new Set(input.excludedConnectionIds ?? []);
  const eligible = input.candidates.filter(
    (candidate) =>
      !excluded.has(candidate.id) &&
      !isLocked(input.state, input.modelId, candidate.id, input.now),
  );
  if (eligible.length === 0) return undefined;

  if (input.settings.strategy !== "round-robin") {
    const candidate = eligible[0]!;
    const previous = input.state.connections[candidate.id];
    return {
      candidate,
      consecutiveUseCount: (previous?.consecutiveUseCount ?? 0) + 1,
      rotated: false,
    };
  }

  const byRecency = [...eligible].sort((a, b) => {
    const diff = lastUsedMs(input.state.connections[b.id]) - lastUsedMs(input.state.connections[a.id]);
    return diff !== 0 ? diff : input.candidates.indexOf(a) - input.candidates.indexOf(b);
  });
  const current = byRecency[0];
  const currentUsage = current ? input.state.connections[current.id] : undefined;
  const currentCount = currentUsage?.consecutiveUseCount ?? 0;
  if (current && lastUsedMs(currentUsage) > 0 && currentCount < input.settings.stickyLimit) {
    return { candidate: current, consecutiveUseCount: currentCount + 1, rotated: false };
  }

  const byOldest = [...eligible].sort((a, b) => {
    const diff = lastUsedMs(input.state.connections[a.id]) - lastUsedMs(input.state.connections[b.id]);
    return diff !== 0 ? diff : input.candidates.indexOf(a) - input.candidates.indexOf(b);
  });
  const next = byOldest[0]!;
  const rotated = current !== undefined && current.id !== next.id;
  return { candidate: next, consecutiveUseCount: 1, rotated };
}

export function createAccountRotationService(
  dependencies: AccountRotationServiceDependencies,
): AccountRotationService {
  const log = dependencies.logger;
  // 选择与状态写回串行化：并发 attempt 不能读到同一个 lastUsedAt 再各自 +1。
  let selectionQueue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = selectionQueue.then(run, run);
    selectionQueue = next.catch(() => undefined);
    return next;
  };

  const readSettings = async (providerId: string): Promise<AccountRotationSettings> => {
    try {
      return normalizeAccountRotationSettings(
        JSON.parse((await dependencies.store.load(`${SETTINGS_KEY_PREFIX}${rotationKey(providerId)}`)) ?? "null"),
      );
    } catch {
      return { ...DEFAULT_ACCOUNT_ROTATION_SETTINGS };
    }
  };

  const readProviderState = async (providerId: string): Promise<ProviderRotationState> =>
    readState(await dependencies.store.load(`${STATE_KEY_PREFIX}${rotationKey(providerId)}`));

  const writeProviderState = async (
    providerId: string,
    state: ProviderRotationState,
  ): Promise<void> => {
    await dependencies.store.save(
      `${STATE_KEY_PREFIX}${rotationKey(providerId)}`,
      JSON.stringify(state),
    );
  };

  return {
    async getSettings(providerId) {
      return readSettings(providerId);
    },

    async saveSettings(providerId, settings) {
      const normalized = normalizeAccountRotationSettings(settings);
      await dependencies.store.save(
        `${SETTINGS_KEY_PREFIX}${rotationKey(providerId)}`,
        JSON.stringify(normalized),
      );
    },

    async select(input) {
      return serialize(async () => {
        const resolved = await dependencies.source.listCandidates(input.providerId);
        if (!resolved) return undefined;
        if (resolved.candidates.length === 0) return undefined;
        // api-key 池的策略随 provider overlay 下发，不读独立设置文件；
        // 其它画像仍走 account-rotation.json（UI 的「账号轮询」卡片写的也是它）。
        const settings = resolved.settings ?? (await readSettings(input.providerId));
        const state = await readProviderState(input.providerId);
        const now = Date.now();

        // 先落失败证据（模型锁），再参与选择：同一请求的下一次 attempt 会跳过它。
        const failedId = input.lastFailure?.connectionId;
        if (failedId) {
          const apiKeyPool = resolved.requestProfile === "api-key";
          const policy = apiKeyPool
            ? apiKeyPoolFailurePolicy(input.lastFailure ?? {}, state.connections[failedId], now)
            : legacyLockPolicy({
                statusCode: input.lastFailure?.statusCode,
                providerErrorCode: input.lastFailure?.providerErrorCode,
              });
          if (policy.ttl !== undefined) {
            state.locks[input.modelId] = {
              ...(state.locks[input.modelId] ?? {}),
              [failedId]: now + policy.ttl,
            };
            if (apiKeyPool) {
              state.connections[failedId] = {
                ...state.connections[failedId],
                backoffLevel: policy.backoffLevel ?? state.connections[failedId]?.backoffLevel,
                lastFailureAt: new Date(now).toISOString(),
              };
            }
          }
        }
        // 清理过期锁，避免状态无限增长。
        for (const [modelId, locks] of Object.entries(state.locks)) {
          const alive = Object.entries(locks).filter(([, until]) => until > now);
          if (alive.length === 0) delete state.locks[modelId];
          else state.locks[modelId] = Object.fromEntries(alive);
        }

        const ordered = [...resolved.candidates].sort(
          (a, b) => Number(b.active) - Number(a.active),
        );
        const picked = pickAccountForRotation({
          candidates: ordered,
          settings,
          state,
          modelId: input.modelId,
          excludedConnectionIds: input.excludedConnectionIds,
          now,
        });
        if (!picked) {
          await writeProviderState(input.providerId, state);
          log?.warn(
            `[account-rotation] no available connection for ${input.providerId}/${input.modelId}`,
          );
          return undefined;
        }
        state.connections[picked.candidate.id] = {
          lastUsedAt: new Date(now).toISOString(),
          consecutiveUseCount: picked.consecutiveUseCount,
        };
        await writeProviderState(input.providerId, state);
        if (picked.rotated) {
          log?.info(
            `[account-rotation] ${input.providerId}/${input.modelId}: ${picked.candidate.id} (${settings.strategy})`,
          );
        }
        return {
          connectionId: picked.candidate.id,
          accessToken: picked.candidate.accessToken,
          ...(picked.candidate.machineId ? { machineId: picked.candidate.machineId } : {}),
          ...(picked.candidate.displayName
            ? { displayName: picked.candidate.displayName }
            : {}),
          requestProfile: resolved.requestProfile,
          rotated: picked.rotated,
          active: picked.candidate.active === true,
          failover: {
            enabled: settings.failoverOnError,
            // 家族账号（zai/bigmodel）的上游业务错误包在 HTTP 200 里，状态码白名单
            // 对它们无意义；且政策是只有额度耗尽才换号、其余错误走重试——所以家族
            // 画像不下发状态码触发，只下发业务码（额度 1005）。api-key 型供应商
            // （Qoder / CodeBuddy / 通用 API Key 池）的错误是真实 HTTP 状态码，
            // 继续走状态码白名单；Key 池另有固定的 9router 规则（含 404 与瞬时失败）。
            statusCodes:
              resolved.requestProfile === "qoder" || resolved.requestProfile === "codebuddy"
                ? settings.failoverStatusCodes
                : resolved.requestProfile === "api-key"
                  ? [...API_KEY_POOL_FAILOVER_STATUS_CODES]
                  : [],
            providerCodes: settings.failoverProviderCodes,
            ...(resolved.requestProfile === "api-key" ? { transient: true } : {}),
          },
        };
      });
    },
  };
}
