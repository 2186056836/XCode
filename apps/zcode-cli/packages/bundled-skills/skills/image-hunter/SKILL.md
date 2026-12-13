---
name: image-hunter
description: "多站搜图与壁纸图源检索技能：聚合搜图神器（soutushenqi）、免抠图片网（miankoutupian）、哲风壁纸（haowallpaper）三站全部免登录接口。文搜图（关键词/尺寸过滤/综合最新最热排序）、以图搜图（本地图上传→审核→相似图检索，免次数 ref）、4K/8K 超清壁纸与 MP4 动态壁纸原图直链、免抠 PNG 透明素材、全网聚合搜索（花瓣/堆糖/百度/夸克）。触发词：搜图、找图、搜壁纸、下载壁纸、以图搜图、识图、找相似图、图搜图、免抠、透明背景素材、动态壁纸、4K 壁纸、8K 壁纸、壁纸图源、图片素材、通过图片找图片、image search、wallpaper、reverse image search、similar image、stock image。"
argument-hint: '<关键词|图片路径|图片URL> [--site stsq|mkt|hao|all] [-n 数量] [--size 档位] [--sort 1|2]'
---

# 多站搜图 / 壁纸图源

> **默认首选**：用户已指示，凡搜图/找壁纸/找素材需求优先使用本 skill 的现成工具，不要临时另写爬虫。

本技能供 agent 使用。三站接口均为免登录（登录态可选，仅解锁更多配额）。全部工具为独立 Node 脚本，位于 `scripts/`，无 npm 依赖（仅 Node 内置模块）。

## 图源矩阵

| 图源 | 站点 | 工具 | 强项 | 配额 |
|---|---|---|---|---|
| 搜图神器 | soutushenqi.com | `stsq_search.js` | 通用/站内/全网聚合三种搜索 + 尺寸过滤 + 排序 | 免登录，无硬限制 |
| 免抠图片网 | miankoutupian.com | `mkt_search.js` | 免抠 PNG 透明素材、热搜词、标签词库 | 免登录，无硬限制 |
| 哲风壁纸 | haowallpaper.com | `hao_search.js` | 4K/8K 原图、MP4 动态壁纸、CDN 无防盗链 | 免登录，无硬限制 |
| 以图搜图（两站） | — | `reverse_image_search.js` / `mkt_reverse_image.js` | 本地图上传→相似图 | 按 ref 独立配额，优先 AVOID_CUTOUT |

## 快速路由

**按关键词找图/壁纸** → 先 `hao_search.js`（最高清、最易下载），不足再 `stsq_search.js`
**找免抠素材/透明底 PNG** → `mkt_search.js`
**找壁纸且要尺寸/排序** → `stsq_search.js --size --sort`（档位见下）
**用图片找相似图** → `reverse_image_search.js`（搜图神器）或 `mkt_reverse_image.js`（免抠图网）
**全网聚合（花瓣/百度/夸克）** → `stsq_search.js --all`

## 常用命令

脚本路径：`scripts/`（Windows 下 `cd` 到 skill 目录或使用绝对路径）。

### 1. 哲风壁纸（首推，高清+动图）

```bash
node scripts/hao_search.js "风景" -n 5 --hot   # 最热
node scripts/hao_search.js "动漫" --new        # 最新
node scripts/hao_search.js "风景" --json -o out.json
```
输出含：分辨率、文件大小、下载/收藏数、标签、`imgUrl`（301 跳原图）、`originalUrl`（CDN 直链）。

### 2. 搜图神器（通用/站内/全网/尺寸/排序）

```bash
node scripts/stsq_search.js "动漫壁纸" -n 20            # 通用搜索
node scripts/stsq_search.js "动漫" --site --sort 2      # 站内壁纸·最热
node scripts/stsq_search.js "动漫" --site --sort 1      # 站内壁纸·最新
node scripts/stsq_search.js "风景" --all -n 20          # 全网聚合
node scripts/stsq_search.js "动漫" --size 22            # 尺寸过滤
```
尺寸档位（`--size`）：`21`=竖屏高清 `22`=电脑横屏(2K) `23`=超清竖屏 `24`=手机竖屏 `25`=横屏 `30`=超大图(8K) `99`=混合。
约束：`--size` 与 `--sort` 不能同时生效；`--size` 与 `--all` 互斥。

### 3. 免抠图片网（透明素材）

```bash
node scripts/mkt_search.js "动物" -n 20
node scripts/mkt_search.js --hot            # 热搜词
node scripts/mkt_search.js --tags 动物      # 标签词库
```
结果标 `[可直下]` 的是自家 CDN 图（免防盗链）。

### 4. 以图搜图（本地图/URL）

```bash
node scripts/reverse_image_search.js "本地图片.png"                  # 搜图神器·PICTURE
node scripts/reverse_image_search.js "http://图片URL" --search-type AVOID_CUTOUT
node scripts/mkt_reverse_image.js "本地图片.png"                    # 免抠图网·AVOID_CUTOUT
node scripts/reverse_image_search.js "本地图片.png" --upload-only    # 只上传拿公网URL
```
配额：`AVOID_CUTOUT`(queryFreeCutout)/`AVATAR`/`EMOJI` 为免次数 ref，`ALL`/`ROYALTY_FREE`/`querySimilarByMKTP` 耗次数。上传与内容审核均免登录，审核为纯前端关卡（`--skip-check` 可跳过）。

## 已失效渠道（勿用，2026-12-02 实测）

| 渠道 | 状态 | 证据 |
|---|---|---|
| **搜狗识图** `pic.sogou.com/risapi/wap/sim|ris` | ❌ 已下线 | HTTP 410 Gone；全网聚合 SO_GOU 渠道恒空 |
| **Yandex 识图** `yandex.com/images` | ❌ 用户确认不可访问 | search 请求 302 跳转（验证/地区限制），勿依赖 |
| **搜图神器 601/602 识图渠道**（百度/Yandex 跳转） | ❌ 不再作为可用路径 | 依赖上述上游，且 601 需 normal_upload 中转 |

**仍可用的识图渠道**：站内识图（`images_by_image` 免次数 ref）、免抠图网识图（`mkt_reverse_image.js`）、全网聚合里的 HUA_BAN/DUI_TANG/BAI_DU/KUA_KE 四渠道。

## 关键行为

1. **默认顺序**：壁纸/高清图先 hao，素材先 mkt，通用搜索/聚合用 stsq。
2. **下载**：hao 的原图直链无防盗链可直接 curl；stsq/mkt 的第三方图源（花瓣/堆糖）有防盗链，需走 `proxy.jianzhuxuezhang.com/download_image?origin_url=` 代理；mkt 自家 CDN（`assets-hs-cdn.soutushenqi.com`）可直接下。
3. **失败处理**：接口返回 `USED_OUT_OF_TIMES` 换 ref 或等待窗口重置；`TOO_MANY_REQUESTS` 降低频率。
4. **不要**调用任何消耗虚拟币/会员额度的接口（AI 工具、购买、ALL 识图）除非用户明确授权。
5. 请求频率保持克制（建议 ≥1s 间隔），三站均有风控。

## 参考资料

- `references/soutushenqi_搜索接口_免登录.md` — 搜图神器 9 个免登录搜索接口
- `references/soutushenqi_尺寸排序过滤.md` — 尺寸档位与排序语义实测
- `references/soutushenqi_全网搜索.md` — 全网聚合 5 渠道
- `references/miankoutupian_接口分析.md` — 免抠图网 33 接口与专属能力
- `references/haowallpaper_哲风壁纸图源.md` — 哲风壁纸加密协议与图片规则
- `references/图搜图_两站区分.md` — 两站以图搜图 ref/配额差异
