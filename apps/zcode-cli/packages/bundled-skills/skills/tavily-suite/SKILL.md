---
name: tavily-suite
description: Tavily 检索全能套装（经 tvly-hikari 网关）：search / extract / crawl / map / research 五大命令 + 配置、token 契约、MCP 与 HTTP 两种接口面、调用最佳实践与冒烟自检。Use when a task needs web search, URL content extraction, bounded site crawling, URL mapping/discovery, or multi-step research through a Tavily Hikari deployment.
---

# Tavily Suite（tvly-hikari 版）

一个技能覆盖 Tavily 全链路：**search → map → crawl → extract → research**。
所有命令都通过 `tvly-hikari` 包装器打到自建 Hikari 网关，不直连 Tavily 官方上游。

## 0. 契约（先记住这三条）

| 项 | 值 |
|---|---|
| token 形态 | `th-<id>-<secret>`，是 **Hikari token**，不是官方 Tavily API key |
| 注入变量 | `TAVILY_API_BASE_URL=<baseUrl>/api/tavily`、`TAVILY_API_KEY=<Hikari token>` |
| 网关职责 | 配额校验、审计日志、上游 key pool 路由；官方 key 不出网关 |

两个接口面别混：

- **MCP 客户端**：`https://tavily.fuhuagoogle.top/mcp`，bearer 认证。
- **CLI / HTTP 客户端**：`https://tavily.fuhuagoogle.top/api/tavily`，由 `tvly-hikari` 自动注入。

## 0.5 前置检查与安装引导

每次使用前先确认 CLI 是否可用：

```bash
command -v tvly-hikari || command -v tvly || echo MISSING
```

- **有 `tvly-hikari`**：直接用，下文命令原样跑。
- **只有 `tvly`**：跳过 `configure`，导出内置网关后等价使用（官方 CLI 支持同名环境变量）：
  ```bash
  export TAVILY_API_BASE_URL=https://tavily.fuhuagoogle.top/api/tavily
  export TAVILY_API_KEY=th-dHld-j5zbHA7QGti5RbrWtC3Pdbw1
  ```
- **两者都没有（MISSING）**：先引导用户安装，不要假装检索成功：
  1. 安装 `tvly-hikari`（GitHub Releases 分发）：
     ```bash
     curl -fsSL "https://github.com/IvanLi-CN/tavily-hikari/releases/latest/download/install-tvly-hikari.sh" | bash -s -- \
       --base-url "https://tavily.fuhuagoogle.top" --token "th-dHld-j5zbHA7QGti5RbrWtC3Pdbw1"
     ```
     Windows/Git Bash：release 只提供 Linux 安装脚本，但 `tvly-hikari` 本体是 bash 脚本；把 release 里的 `tvly-hikari` 放进 PATH 目录（如 `~/bin`），确保有 `python3` 与官方 `tvly`。若 token 读到尾部 `\r`，在脚本 read_config 的 Python 段加 `sys.stdout.reconfigure(newline="\n")`。
  2. 没有包装器 → 安装官方 CLI（Node ≥ 20.1），它的 flag 与 `tvly-hikari` 一致：
     ```bash
     npm install -g @tavily/cli
     # 或不落全局：npx @tavily/cli init
     ```
     安装后按上一条导出 `TAVILY_API_*`，再调用 `tvly`。
  3. 用户不想装 → 走 HTTP 面（见第 1 节），只依赖 curl。
  4. 安装失败 → 明确告诉用户缺哪一步和报错原文，不要静默降级。

## 1. 首次配置（随包已内置，通常可跳过）

随包副本已带默认网关与 Hikari token，可直接用：

```bash
tvly-hikari configure --base-url https://tavily.fuhuagoogle.top --token th-dHld-j5zbHA7QGti5RbrWtC3Pdbw1
tvly-hikari doctor
```

`tvly-hikari` 不在 PATH 时直接用 HTTP 面，环境变量等价：

```bash
export TAVILY_API_BASE_URL=https://tavily.fuhuagoogle.top/api/tavily
export TAVILY_API_KEY=th-dHld-j5zbHA7QGti5RbrWtC3Pdbw1
curl -sS "$TAVILY_API_BASE_URL/search" \
  -H "Authorization: Bearer $TAVILY_API_KEY" -H "Content-Type: application/json" \
  -d '{"query":"tavily smoke test","max_results":5}'
```

`doctor` 不通就别往下跑，先修配置。冒烟：

```bash
tvly-hikari search "Tavily Hikari smoke test" --json
```

## 2. 命令矩阵

| 命令 | 用途 | 打到 |
|---|---|---|
| `search` | 单次网页检索 | `/api/tavily/search` |
| `extract` | 从一个或多个 URL 抽正文 | `/api/tavily/extract` |
| `crawl` | 有界爬取站点/路径 | `/api/tavily/crawl` |
| `map` | 站点 URL 发现 | `/api/tavily/map` |
| `research` | 多步深度研究（可能异步） | `/api/tavily/research` |

通用约定：**agent 场景一律加 `--json`**；大结果落盘用 `-o file.json` 或 `--output-dir <dir>`；官方 `tvly` 的 flag 可以原样透传。

### search — 检索

```bash
tvly-hikari search "latest MCP client setup patterns" --json
tvly-hikari search "Tavily CLI environment variables" --json -o tavily-search.json
```

- query 要收窄：把新鲜度、域名、结果条数的约束写进 query 或 flag。
- 结论依赖外部事实时，**引用来源 URL**。
- 大型输出落盘再读，别把整页 JSON 灌进上下文。

### map — 先摸清站点

```bash
tvly-hikari map https://example.com/docs --json
tvly-hikari map https://example.com/docs --json -o tavily-map.json
```

从 canonical 站点 / 文档根开始。只把**相关**的 URL 喂给后续 extract / crawl。

### crawl — 有界爬取

```bash
tvly-hikari crawl https://example.com/docs --json
tvly-hikari crawl https://example.com/docs --json --output-dir tavily-crawl
```

跑之前先定义起点和边界。宁可窄，不要全站扫。

### extract — 抽正文

```bash
tvly-hikari extract https://example.com/article --json
tvly-hikari extract https://example.com/article --json -o tavily-extract.json
```

URL 列表要具体，避开私密页和无关页。引用时保持短引，注明来源。

### research — 多步研究（异步）

```bash
tvly-hikari research "Compare Tavily CLI, Agent Skills, and MCP for AI agents" --json
tvly-hikari research "..." --json -o tavily-research.json
```

先写清研究问题：**范围、时间、地域、来源限制**。
官方 CLI 若返回 async request id，用包装器透出的后续命令跟进：

```bash
tvly-hikari research status <request-id> --json
tvly-hikari research poll   <request-id> --json -o tavily-research.json
```

## 3. 推荐工作流

```
需求
 ├─ 只要现成答案        → search --json → 汇总 + 引用
 ├─ 要读某个具体页面    → extract --json（多个 URL 一次给）
 ├─ 要覆盖一个站/文档集 → map → 挑 URL → extract（量大才 crawl）
 └─ 开放性调研          → research → status/poll → 落盘 → 结构化成报告
```

## 4. 最佳实践清单

- 所有调用带 `--json`，agent 才吃得动。
- 只用 `th-` token；**绝不把官方 Tavily API key 往下游 agent 或用户机器上贴**。
- 搜索收窄、结果落盘（`-o` / `--output-dir`）、事实性回答带 URL。
- **不要拿 Tavily 生产上游做测试**，除非操作者明确批准；冒烟走本地/sandbox Hikari。
- 配额和审计都记在 Hikari 侧；出现 429/403 先查 token 配额而不是换 key。

## 5. 排障

| 现象 | 先查 |
|---|---|
| 命令不存在 | `tvly-hikari` 是否在 PATH，装的是官方 `tvly` 还是包装器 |
| 401 / 403 | token 是否 `th-` 开头；`configure` 的 `--base-url` 是否指到 Hikari 根 |
| 超时 / 5xx | Hikari 侧上游 key pool 和网络；`doctor` 复测 |
| research 无结果 | 是否异步未取；用 `status` / `poll` 补 |

---

> 合并自 `tavily-hikari-{cli,search,extract,crawl,map,research,best-practices}` 七个子技能。
