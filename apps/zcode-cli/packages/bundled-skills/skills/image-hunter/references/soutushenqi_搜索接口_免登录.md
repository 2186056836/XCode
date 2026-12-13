# 搜图神器 搜索类接口（免登录实测）

> 实测时间：2026-12-01，全程**不带 token / cookie**，仅带 `sign` + `timestamp` + 公共参数
> 签名：`MD5(k=v&...&key=d9fd3ec394)` 大写；公共参数 `product_id=52&version_code=313`
> 方法来源：`images.js` / `image2.js` chunk 逆向 + 复现签名实测

## Base 映射

| 代码变量 | 域名 |
|---|---|
| `n` / `X` / `dt` | `https://wallpaper.soutushenqi.com` |
| `l` / `a5` / `Ry` | `https://proxy.jianzhuxuezhang.com` |
| `m` / `bf` / `yt` | `https://community-backend.soutushenqi.com/cykj_community` |

## 一、确认免登录（无 token 返回 code=200）

### wallpaper.soutushenqi.com（POST form，body 带 sign）

| 方法 | 路径 | 关键参数 | 返回结果 |
|---|---|---|---|
| POST | `/v1/search/inSizeType` | `page,search_word,size_type(数字),theme_type` | code=200 图片列表 |
| POST | `/v1/search/pcScreen` | `page,search_word,sort_type,size_type(数字)` | code=200 电脑壁纸列表 |
| POST | `/v2/search/commonList` | `page,search_word,sort_type,table_type` | code=200 通用搜索列表 |
| POST | `/v1/wallpaper/list` | `page,search_word,searchMode,sort[,sizeType]` | code=200 壁纸列表 |
| POST | `/v2/channel/queryByCategory` | `category,page` | code=200 |
| POST | `/v2/home/imageList` | `sort_type,page,size_type(数字)` | code=200 首页图库 |
| GET | `/api/v1/association/list` | `association_type,page,sort_type,tag_type,page_size,min/max_width,min/max_height` | code=200 关联词/联想词 |
| POST | `/v2/album/list` | `page,categroy,is_encrypt,forbid_search_scene,sort_type,is_large_scale` | code=200 |

### proxy.jianzhuxuezhang.com（GET，无签名）

| 方法 | 路径 | 关键参数 | 返回结果 |
|---|---|---|---|
| GET | `/get_third_party_image` | `searchWord,page,channels` | 200，返回 `{"images":{"HUA_BAN":[...]}}` |

`channels` 可选值（来自 `image2.js`）：`HUA_BAN`、`DUI_TANG`、`BAI_DU`、`SO_GOU`、`KUAI_KE`。

## 二、参数注意事项（踩坑点）

- `size_type` 必须是**数字**（0/1/22...），传字符串 `"NO_LIMIT"` 会 301 `For input string`。
  - `sizeType` 与 `size_type` 是两个不同参数：wallpaper/list 用 `sizeType`，inSizeType/pcScreen/home 用 `size_type`。
  - `v1/wallpaper/list` 传 `sizeType:0` 会 400「暂不支持该类型的图片尺寸」，**不传**或传有效枚举才 200。
- GET 接口（association/list）参数与 sign 都放 query；POST 接口放 body。
- `v2/channel/queryByCategory`、`v2/home/imageList` 实际是 **POST**，用 GET 会 301「method not supported」。
- `api/v1/association/list` 实际是 **GET**，用 POST 会 301。

## 三、被排除的搜索接口（需登录 / 其它）

| 接口 | 情况 |
|---|---|
| `community/tools/images_by_image` | 以图搜图站内接口，需正确签名，裸请求被 WAF 403（详见 recognizePicture 报告） |
| `community/tools/images_by_text` | 以文搜图，走 community 域签名 |

## 复现脚本

- `C:/Users/Administrator/AppData/Local/Temp/stsq_search_probe.js` — 搜索接口批量探测
