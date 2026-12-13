---
name: xcode-proxy-pool
description: "Use when configuring XCode proxy pools or per-connection proxy bindings: adding/editing/deleting/testing a pool, assigning a pool to a provider connection — Qoder / CodeBuddy accounts, zai / bigmodel Coding Plan accounts, or a row in an api-key provider's multi-key pool — batch-applying one pool to all connections, cycling pools across connections, enabling/disabling a pool, and explaining proxy egress — which traffic uses a pool, which follows XCode's global proxy, and why a bound connection ignores the global proxy. Also covers the multi-key rotation/cooldown rules behind those key rows, and the config file shapes behind these settings for reading or diagnosing only."
when_to_use: "Only when the user is talking about XCode's own proxy configuration — 代理池, 代理出口, 全局代理, 账号绑代理, 多 Key 绑代理, Key 池, 某个账号/某把 Key 不走全局代理. Not for general HTTP proxy questions, curl -x debugging, or writing a proxy into some other app's config."
---

# XCode 代理池配置

一句话模型：**出口绑定在「连接」上，不在「供应商」上**。连接有三种：Qoder / CodeBuddy 账号、zai / bigmodel 的 Coding Plan 账号、以及 **api-key 供应商多 Key 池里的每一把 Key**（含默认「API Key」栏候选）。配置载体是设置页里的「代理池」与「代理出口」，agent 侧走 `ProxyPool` 工具，**不要去手改配置文件**。

## 1. 三个状态（穷尽，不要发明第四个）

| 状态 | 出口 |
| --- | --- |
| 已绑定某个启用的池 | 该连接的全部提供商流量（登录、模型请求、签到）走该池，**不再走全局代理** |
| 未绑定 | 跟随 XCode 全局代理状态：全局设了就用，没设就走直连 |
| 绑定但池被停用 / 地址无效 | **硬直连**，绝不回落全局代理 |

第三条是最容易讲错的地方：池停用是「关掉这个出口」，不是「回退到全局代理」。用户问「为什么这个账号没走全局代理」时，先查它是不是绑定了一个被停用的池。

`distribute`（轮流分配）的语义是**按连接轮转，每个连接固定拿一个池**，不是按请求轮换。不要描述成「每次请求换 IP」；多 Key 供应商轮转的是 Key 行，不是请求。

## 2. 工具接口

工具名 `ProxyPool`，一个 `action` 枚举，扁平入参（没有 provider 层级，不要拼嵌套对象）。

| action | 必填 | 说明 |
| --- | --- | --- |
| `list` | — | 读全部池 + 供应商摘要（含 `supportsConnections` / `accountCount` / `boundAccountCount`）；给 `providerId` 时附带该供应商的连接与绑定视图。**任何其它 action 前先跑这个拿 id** |
| `save` | `poolName`, `proxyUrl` | 新建池；带 `poolId` 则是更新。可选 `noProxy`（绕过规则）、`isActive`、`strictProxy` |
| `delete` | `poolId` | 删池；所有绑定它的连接回到「未绑定 = 跟随全局」 |
| `set_active` | `poolId`, `isActive` | 启停池。停用后绑定者变硬直连 |
| `test` | `poolId` 或 `proxyUrl` | 真发一个出网请求探测出口 IP；可选 `testUrl` 覆盖探测目标 |
| `bind_account` | `providerId`, `accountId`, `poolId` | 单连接绑池（账号或 Key 行） |
| `unbind_account` | `providerId`, `accountId` | 解绑，回到跟随全局 |
| `apply_to_all` | `providerId`, `poolId` | 把某池套用到该供应商全部连接（含所有 Key 行） |
| `clear_all` | `providerId` | 清空该供应商全部绑定（等价于对全部连接解绑） |
| `distribute` | `providerId` | 按 `poolIds` 顺序轮流分配；`poolIds` 可省或传空数组 = 用当前全部启用的池（没有任何启用池时会被拒） |

`proxyUrl` 支持 `http` / `https` / `socks4` / `socks4a` / `socks5` / `socks5h`（`socks4a` / `socks5h` 是别名，分别归一到 socks4 / socks5），带认证写成 `http://user:pass@host:port`；只写 `host:port` 也接受，按 `http` 处理。控制字符、反引号、`$` 会被拒。

返回值：所有 action 都回当前全量 `pools` + `providers` 摘要，`provider` 相关的 action 再回该供应商的 `provider` 视图（含 per-connection `boundEntryId`），`test` 额外回 `test`（`ok` / `status` / `elapsedMs` / `exitIp` / `error`）。所以**改完不用再读一次**。

## 3. id 怎么来（最容易踩的坑）

- `poolId`、`accountId` **只能从 `list` 的返回里取**，不许自己编。`save` 传一个不存在的 `poolId` 不会报错，它会**新建一个池**；`accountId` 写错则是绑了个永远不会被用到的 key，工具还回 success。
- `providerId` 用带前缀的规范形式，就是 `list` 里 `providers[].providerId` 的原样字符串。当前有四类：

| 连接类型 | `providerId` 形态 | `accountId` |
| --- | --- | --- |
| Qoder / CodeBuddy 账号 | `other:qoder`、`other:qoder-cn`、`other:codebuddy`、`other:codebuddy-cn` | Qoder 取 `x-qoder-internal-user-id`，CodeBuddy 取 JWT `sub` |
| zai / bigmodel 账号族 | family 伪 id `zai` / `bigmodel` | `accountRef`：`zai:<identity>` / `bigmodel:<identity>` |
| api-key 供应商（开了 Key 池） | 该供应商自己的规范 providerId（以 `list` 为准，不要假设） | Key 池条目 id；默认「API Key」栏候选是 `api-key`（撞名时 `api-key-2`…） |
| 其它供应商 | — | 没有连接概念，一律吃全局代理，不要试图绑池 |

- `other:qoder` 与 `other:qoder-cn` 是**两份独立的账号表**（国内 / 海外区）。在哪个区读到账号，就绑哪个区的 `providerId`；跨区绑会写到一个永不使用的 id 上。
- zai / bigmodel 一个 family 下可能有 start-plan / individual / team 多个 provider；`ProxyPool` 用 family 伪 id 读账号，绑定会**整族同步写**到所有 family provider（agent 只读本次实际使用的那一个）。只列当前还有 accessToken 的账号——登出但未删除的账号不会出现，也不该绑。
- api-key 供应商的连接是**每把 Key 一行**，不是「一个供应商一行」。默认「API Key」栏的 Key 不在池里时仍然是一条候选，也可以单独绑池；池为空时没有 Key 行，也就没有 Key 级出口入口。
- 用户口头说的「邮箱 / 昵称 / 备注」对应视图里的 `email` / `displayName`，要映射回 `id` 再传。Key 行的 `displayName` 是池里的备注，未填时是 `Key 1` / `Key 2`…；默认栏候选显示 `API Key`。

## 4. 多 Key 池（api-key 供应商）

供应商的 access 是 `api-key` 且 `apiKeys` 池非空时，`supportsConnections=true`，池里每把 Key（以及默认「API Key」栏候选）都是一条连接，可逐条绑不同的出口。三条规则不要讲反：

1. **行序即优先级**：池内按行序参与轮询；「API Key」栏的 Key 不在池里时排最前，作为默认候选一起轮询。界面靠 ↑↓ 调序，没有「设为默认」按钮。
2. **失败换 Key 固定开启**：429、401、402、403、404 以及网络 / 超时 / 代理类瞬时失败会换下一把 Key；界面不提供关闭开关。冷却：429 指数退避 2s 起、封顶 5 分钟；401/402/403/404 冷却 2 分钟；5xx 与无状态码的网络失败 30 秒；其余 4xx 不锁不换。
3. **池为空 = 未启用轮询**：此时行为与单 Key 完全一致，`ProxyPool` 也看不到 Key 行。不要为了「能让每把 Key 绑代理」而让用户先随便加 Key——按用户真实需要来。

Key 池本身的增删、备注、排序在设置页的供应商卡片里（API Key 栏 + Key 池），**`ProxyPool` 工具不写 Key**；也不要手改 `provider_config.json`。Key 行绑定的出口会随该 Key 的请求生效；「使用详情」的账号列显示的 `accountId` / `accountDisplayName` 就是 Key 行 id 与备注。

## 5. 典型流程

新建一个池并验证，再套给某个供应商的全部连接：

```
ProxyPool { action: "save", poolName: "sydney-1", proxyUrl: "http://user:pass@1.2.3.4:7897" }
ProxyPool { action: "test", poolId: "<上一步返回的 id>" }        ← 报告 exitIp
ProxyPool { action: "apply_to_all", providerId: "other:qoder", poolId: "<id>" }
```

只给一个连接换出口：

```
ProxyPool { action: "list", providerId: "other:qoder" }          ← 拿 accountId
ProxyPool { action: "bind_account", providerId: "other:qoder", accountId: "<id>", poolId: "<poolId>" }
```

多 Key 供应商按 Key 行绑（accountId 用 Key 行 id，不是序号）：

```
ProxyPool { action: "list", providerId: "<api-key provider id>" }   ← 拿 Key 行 id / 备注
ProxyPool { action: "bind_account", providerId: "<同上>", accountId: "<Key 行 id>", poolId: "<poolId>" }
```

解绑或停用：

```
ProxyPool { action: "unbind_account", providerId: "other:qoder", accountId: "<id>" }   ← 回到跟随全局
ProxyPool { action: "set_active", poolId: "<id>", isActive: false }                    ← 绑定者转硬直连
```

## 6. 错误与拒绝

`save` 的入参校验失败会回稳定错误码，按码改参数重试即可，不要换参数硬试：

- `proxy-pool-name-required` — 没给名字（新建时 `poolName` 必填）
- `proxy-url-required` / `proxy-url-invalid-characters` / `proxy-url-unparsable`
- `proxy-url-unsupported-scheme` — scheme 不在 http/https/socks4/socks4a/socks5/socks5h 之内
- `proxy-url-missing-host`

其它情况：

- 回 `-32601` / 提示代理池服务不可用 → 这个 Host 没装配代理池服务（老版本）。告诉用户升级应用，别去改配置文件。
- `providerId` 未知 → 视图为 null，回 `Unknown provider id: ...`。回头用 `list` 取规范 id。
- 某个 Key 行没有出口选择器 → 先看该供应商的 `supportsConnections`：池为空（`accountCount=0`）或 access 不是 `api-key` 时本来就没有 Key 级绑定入口；先让用户在设置页把 Key 池配好。
- 绑了却「没生效」→ 确认绑定的是 `list` 里的连接 id；Key 池的轮询游标只认该 id，写错会静默成功但永远选不到。

## 7. 权限与副作用

- `list` 只读，计划模式放行。
- `test` 只读但会真发一次出网请求，需要确认。
- 其余 action 改的是**应用级配置**（对所有 workspace 生效，不属于任何一个 workspace），一律需要确认，且**计划模式下不允许**。用户没让你改就别改。

改完不用重启，下一个请求生效。用户问「为什么某账号/某把 Key 的流量没走全局代理」时，答「它绑了池」并说出池名与出口 IP；这就是设计如此。

## 8. 落盘位置（仅供排查，禁止手改）

- 池定义：`<dataBaseDir>/.xcode/v2/setting.json` → `proxyPools`（dataBaseDir 默认家目录，`ZCODE_DATA_BASE_DIR` 可覆盖）
- 绑定的落点：提供商配置的 `api.proxy` → `<dataBaseDir>/.xcode/v2/provider_config.json`；zai / bigmodel 的绑定整族同步写在所有 family provider 上

绑定是「连接 → 单个池」的映射，没有供应商级的开关，也没有存进配置的轮换策略——所以**不存在**「这个供应商启用了代理池」这种状态，别去找它。旧版本写下的一些历史 `api.proxy` 形状会在读取时被判为无效并降级成「未绑定」，用户需要在新的界面里重新绑一次。

手工编辑这两个文件会和正在运行的应用互相覆盖（应用写完约 1 秒后可能被另一份进程重写），所以让用户走设置页或让 agent 走 `ProxyPool` 工具。
