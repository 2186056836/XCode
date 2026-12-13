# 哲风壁纸（haowallpaper.com）图源接入

> 来源：`haowallpaper-crawler-main.zip`（Python 爬虫，2025-05 版）+ 当前站点前端逆向（2026-12-01）
> 结论：爬虫包已**过时**（站点加密协议升级），但 key 思路可复用。已完成全链路逆向并做成 Node 工具 `hao_search.js`

## 一、爬虫包 vs 当前站点的差异（关键）

| 项 | 爬虫包（旧） | 当前站点（实测） |
|---|---|---|
| 请求加密 key | `haowallpaper2024`（AES-CBC） | **`68zhehao2O776519`** / iv `aa176b7519e84710` |
| 响应加密 | 同 key CBC | 优先 **`hwa1.` 信封 = HKDF(SHA-256) → AES-GCM** + gzip；CBC 兼容模式仍可用 |
| 旧 key 实测 | - | 直接 400 `PUBLIC_REQUEST_INVALID` |

前端 chunk `l6-GYTQ3.js` 中完整还原：
- 请求封装 `encryptRequest`（AES-CBC + base64）
- 响应信封 `hwa1.` + HKDF(salt `hao-web-response-hkdf-v1`, info `hao-web-response-aes-gcm-v1`) → AES-GCM-256 + gzip
- 明文兼容前缀 `hwd1:`

## 二、打通的链路（全部实测）

### 列表接口
```
GET https://haowallpaper.com/link/pc/wallpaper/wallpaperList
    ?data=<base64( AES-CBC( JSON{page,rows,sortType,isFavorites} ) )>
响应: {status:200, data:"<base64 CBC>"}
    → 解密得 {"capped":..,"list":[...]}
```
`sortType`: 1=最新 2=最热 3=随机（与爬虫包一致，仍有效）

### 字段
```
fileId（资源ID）, wtId, rw/rh（分辨率）, fileMb,
labelList[]（标签）, downCount, favorCount, createTime,
thumbPath / previewPath / thumbTiers[]（多档缩略图）
```

### 图片 URL 规则
```
缩略/裁切:  /link//common/file/getCroppingImg/<fileId>  → 301 → CDN
动图 MP4:   /link//common/file/getVideoReduce/<fileId>
原图直链:   https://img.haowallpaper.com<previewPath>   （200 image/webp，免签免登录）
缩略直链:   https://img.haowallpaper.com<thumbPath>
```
实测：原图 `pre_cache_file/...png` 与缩略 `cache_file/...webp` 均直出，无防盗链。

## 三、工具 `hao_search.js`（已实测）

```
node hao_search.js "风景" -n 5 --hot      # 最热
node hao_search.js "风景" --new           # 最新
node hao_search.js "风景" --rand          # 随机（默认）
node hao_search.js "风景" --json -o out.json
```
输出含：分辨率、文件大小、下载/收藏数、标签、**原图 CDN 直链**（imgUrl 为 301 跳转、originalUrl 为直链）。

## 四、当前工作目录图源全家福

| 工具 | 站点 | 特点 |
|---|---|---|
| stsq_search.js | 搜图神器 | 4 引擎（通用/站内/全网/尺寸）+ 排序 |
| mkt_search.js | 免抠图网 | 免抠素材 + 热搜词/标签库，自家 CDN 可直下 |
| reverse_image_search.js / mkt_reverse_image.js | 两站以图搜图 | 免次数 ref |
| **hao_search.js** | **哲风壁纸** | **高分辨率原图（6912×4320）+ MP4 动图，CDN 直链无防盗链** |

哲风壁纸的独特价值：4K/8K 原图 + 动态壁纸 MP4，且 CDN 无防盗链——是目前接入的图源里下载最顺的。

## 五、附注

- 爬虫包解压在工作目录 `haowallpaper/`（原始 zip 在 Downloads）
- 响应若升级为纯 hwa1 信封（CBC 拿不到），需实现 HKDF+AES-GCM+gzip 解包（前端逻辑已完整提取，可随时补）
- 站点有百度统计/Clarity 埋点，批量爬取注意频率
