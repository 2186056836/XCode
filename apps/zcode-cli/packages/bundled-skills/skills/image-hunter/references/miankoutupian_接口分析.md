# 免抠图片网（miankoutupian.com）接口分析

> 这是搜图神器「免抠图识图」跳转的目标站，同一套系统（搜图神器系）
> 前端：`picture_free/v3.1.4`，bundle `index-DsqZhxSY.js`
> 分析时间：2026-12-01，方法：bundle 静态提取 + 复现签名实测

## Base 常量

| 代码变量 | 域名 |
|---|---|
| Ue | `https://wallpaper.soutushenqi.com` |
| Zu | `https://proxy.jianzhuxuezhang.com` |
| _J | `https://community-backend.soutushenqi.com/cykj_community` |
| rne | `https://api.jianzhuxuezhang.com/jzxz` |

本站特有：`product_id=53`、`productType=MKTP`、`version_code=314`（SA=3.1.4），签名算法同搜图神器（`MD5(k=v&...&key=d9fd3ec394)`）。

## 一、免抠图专属接口（全部免登录实测 code=200）

| 方法 | 路径 | 参数 | 结果 |
|---|---|---|---|
| POST | `/api/v1/avoid_cut/list` | `page,loose=false,page_size,search_word,scene_type=13,is_large_scale=-1` | 200，免抠图搜索列表 |
| GET | `/api/v1/avoid_cut/hot_word` | `amount=10` | 200，热搜词 |
| GET | `/api/tag/pool/avoid_cut_search` | `tag` | 200，标签/二级词库 |
| GET | `/get_third_party_image`(proxy) | `searchWord,page,channels[]` | 200，第三方聚合搜索 |

实测样本：
```
hot_word → {"hotWord":["eva","生日","花","粉色","圣诞树","底座","蓝色"]}
avoid_cut/list("动物") → [{"id":13969643,"detailInfo":"猫meme表情包",
  "largeUrl":"https://a-ho-img.dtstatic.com/...","width":607,"height":453,...}]
tag_pool("动物") → [{"firstTag":"免抠-卡通插画","secondTag":["免抠-水彩动物",...]}]
```

## 二、以图搜图

- `community/tools/images_by_image` — 同搜图神器主站（有次数限制）
- `POST proxy/normal_request` → `https://pic.sogou.com/risapi/wap/sim` — 搜狗识图（已 410）

## 三、其它接口（33 个全量）

```
wallpaper  /captcha/refresh, /captcha/valid
wallpaper  /v1/config/queryConfig(s), /v2/home/dialog, /timeStamp
wallpaper  /users, /spaces/moment, /spaces/concern, /spaces/concern_moment
wallpaper  /spaces/refer_users, /spaces/count/home
wallpaper  /api/v1/account/{login,info,smscode,register,resetPassword,updateInfo,user_info/,modifyPhone}
wallpaper  /moment, /moment/, /moment/{detail,like/,dislike/}
wallpaper  /api/v1/avoid_cut/list, /api/v1/avoid_cut/hot_word, /api/tag/pool/avoid_cut_search
wallpaper  /v1/shopping/list, /v1/shopping/getCommodity
proxy      /normal_request, /get_third_party_image
community  /tools/images_by_image
```

## 四、图片下载

自家 CDN 图片**可直接下载**（免登录、无防盗链）：
```
https://assets-hs-cdn.soutushenqi.com/ai_images/<uuid>.png  → 200 image/png RGBA
```
第三方图源（hb.aicdn / huaban / 3d66 等）仍有防盗链。

## 五、工具集成

`stsq_search.js` 新增 `--mkt` 模式：
```
node stsq_search.js "动物" --mkt -n 10
```
走 `avoid_cut/list`（product_id=53, scene_type=13），实测正常返回免抠图列表。

## 六、结论对比

| 能力 | 搜图神器主站 | 免抠图网 |
|---|---|---|
| 文搜图 | v2/search/commonList 等，免登录 | avoid_cut/list，免登录，免抠素材专用 |
| 热搜词/标签库 | - | hot_word / tag_pool，免登录 |
| 图搜图 | images_by_image（次数限制）/搜狗（410） | 同左 |
| 图片下载 | 第三方防盗链 | 自家 CDN 可直接下 |

复现脚本：`C:/Users/Administrator/AppData/Local/Temp/extract_mkt.js`
