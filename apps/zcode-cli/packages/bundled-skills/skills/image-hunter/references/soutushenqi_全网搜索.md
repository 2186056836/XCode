# 全网聚合搜索接口

> 接口：`GET https://proxy.jianzhuxuezhang.com/get_third_party_image`
> 实测时间：2026-12-01，免登录、**免签名**

## 接口

```
GET https://proxy.jianzhuxuezhang.com/get_third_party_image
    ?searchWord=<关键词>&page=<页码>&channels=HUA_BAN,DUI_TANG,BAI_DU,SO_GOU,KUA_KE
```
- 无 sign、无 token、无 timestamp
- 返回 `{"images":{<渠道>:[...]}}`

## 次数/限流实测：**无明显限制**

- 连续 12 次高频调用（无间隔）：全部 200，每次满 30 条，无 429/限流
- 翻页深度 page=0~19：全部 200，每页稳定返回（3 渠道合计 90 条）
- 各种关键词（含生僻/乱码）：全部 200

对比：以图搜图 `images_by_image` 会返回 `USED_OUT_OF_TIMES`（次数限制），而全网搜索这个聚合接口**没有同类限制**。实测期间未触发任何配额错误。

（注：接口背后是第三方图站聚合，极端高频仍可能被上游风控，但实测常规使用无限制。）

## 内容过滤实测：**无内容级审核**

用多组关键词（普通词 / 边缘词 / 成人词 / 英文成人词）测返回行为：

- 接口**没有内容审核过滤**——图站返回什么就原样给什么，不带敏感词拦截、不返回空、无过滤提示码
- 返回体里的 `errs: {"<渠道>":"channel X has no data"}` 仅表示"该渠道本次没数据"，**不是违规过滤**：
  - 普通词"风景"也有 `errs`（SO_GOU 无数据），但仍返回 114 条
  - 成人词测试同样正常返回图片列表，desc 为图站原始标题
- 不同关键词的返回差异来自**各上游图站自身的搜索结果覆盖**，与本接口策略无关

即：该聚合接口是纯透传代理，内容取决于 HUA_BAN/DUI_TANG/BAI_DU/KUA_KE 四个图站各自返回。

## 渠道存活实测（关键词"风景"）

| 渠道 | 名称 | 状态 | 单次返回数 |
|---|---|---|---|
| HUA_BAN | 花瓣 | ✅ | 30 |
| DUI_TANG | 堆糖 | ✅ | 24 |
| BAI_DU | 百度 | ✅ | 30 |
| SO_GOU | 搜狗 | ❌ 已下线 | 0（2026-12-02 复验：搜狗 risapi 410，聚合恒空） |
| KUA_KE | 夸克 | ✅ | 30 |

> 2026-12-02 更新：搜狗识图官方 risapi 已 410；Yandex 识图经用户确认不可访问。请求 channels 建议只传 `HUA_BAN,DUI_TANG,BAI_DU,KUA_KE`。

## 返回字段

```
largeUrl, thumbUrl, width, height, desc, imageType, pinId, nextStart, createTime
```

## 工具集成

`stsq_search.js --all` 模式：
```
node stsq_search.js "风景" --all -n 20
node stsq_search.js "风景" --all --json -o out.json
```
自动聚合 5 渠道结果，标注来源渠道（`source` 字段）。

## 图片下载注意

全网聚合的图片多为第三方图床（hb.aicdn / huaban / baidu / 抖音CDN 等），**普遍有防盗链**，直接 curl 会 405/567。两种解决办法：
1. 走搜图神器代理下载：`POST proxy/download_image` `{"origin_url":<largeUrl>}`
2. 用免抠图网自家 CDN 图（`--mkt` 模式，可直接下）
