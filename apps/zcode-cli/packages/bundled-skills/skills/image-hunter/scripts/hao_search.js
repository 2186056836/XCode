#!/usr/bin/env node
// 哲风壁纸（haowallpaper.com）图源工具
// 协议（2026-12 逆向）：
//   请求: GET /link/pc/wallpaper/wallpaperList?data=<AES-128-CBC(JSON)>
//         key=68zhehao2O776519 iv=aa176b7519e84710（旧 key haowallpaper2024 已弃用）
//   响应: {status,msg,data:"<base64 AES-CBC 同 key>"}（新 hwa1. AES-GCM 信封兼容降级到 CBC）
//   图片: /link//common/file/getCroppingImg/<fileId> → 301 → img.haowallpaper.com/cache_file/...png（原图）
//   视频: /link//common/file/getVideoReduce/<fileId>
//
// 用法：
//   node hao_search.js "风景"                # 搜索（页面搜索词匹配）
//   node hao_search.js --hot                 # 最热 (sortType=2)
//   node hao_search.js --new                 # 最新 (sortType=1)
//   node hao_search.js --rand                # 随机 (sortType=3, 默认)
//   node hao_search.js "风景" -n 30 -p 1     # 数量/页码
//   node hao_search.js "风景" --json         # JSON 输出
//   node hao_search.js "风景" -o out.json    # 写文件

const crypto = require("crypto");
const https = require("https");
const fs = require("fs");

const KEY = "68zhehao2O776519";
const IV = "aa176b7519e84710";
const LIST_URL = "https://haowallpaper.com/link/pc/wallpaper/wallpaperList";
const IMG_BASE = "https://haowallpaper.com/link//common/file/getCroppingImg/";
const VID_BASE = "https://haowallpaper.com/link//common/file/getVideoReduce/";
const CDN = "https://img.haowallpaper.com";

function encReq(obj) {
  const c = crypto.createCipheriv("aes-128-cbc", Buffer.from(KEY), Buffer.from(IV));
  return Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]).toString("base64");
}
function decCBC(b64) {
  try {
    const d = crypto.createDecipheriv("aes-128-cbc", Buffer.from(KEY), Buffer.from(IV));
    return Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]).toString("utf8").replace(/\0.*$/, "");
  } catch (e) { return null; }
}
function get(url) {
  return new Promise((res, rej) => {
    const r = https.request(url, { headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept": "application/json, text/plain, */*",
      "Referer": "https://haowallpaper.com/mobileView",
      "Origin": "https://haowallpaper.com",
    } }, x => {
      let d = ""; x.on("data", c => d += c);
      x.on("end", () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error("bad json: " + d.slice(0, 100))); } });
    });
    r.on("error", rej); r.setTimeout(20000, () => { r.destroy(); rej(new Error("timeout")); }); r.end();
  });
}
async function fetchList(page, rows, sortType) {
  const url = LIST_URL + "?data=" + encodeURIComponent(encReq({ page, rows, sortType, isFavorites: false }));
  const j = await get(url);
  if (j.status !== 200) throw new Error("API " + j.status + ": " + (j.msg || ""));
  const plain = decCBC(j.data);
  if (!plain) throw new Error("响应解密失败（新协议 hwa1?）");
  const d = JSON.parse(plain);
  return d.list || [];
}
function fmt(it) {
  const original = CDN + it.previewPath || "";
  return {
    id: it.fileId,
    wtId: it.wtId,
    desc: (it.labelList || []).join(","),
    size: it.rw + "x" + it.rh,
    fileMb: it.fileMb,
    down: it.downCount,
    fav: it.favorCount,
    time: it.createTime,
    originalUrl: original,
    imgUrl: IMG_BASE + it.fileId,   // 301 → 原图
    videoUrl: VID_BASE + it.fileId,
    thumbUrl: CDN + (it.thumbPath || ""),
  };
}

function parseArgs(argv) {
  const a = { keyword: "", page: 1, n: 20, sort: 3, json: false, out: "" };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "-p" || x === "--page") a.page = parseInt(argv[++i], 10) || 1;
    else if (x === "-n" || x === "--num") a.n = parseInt(argv[++i], 10) || 20;
    else if (x === "--hot") a.sort = 2;
    else if (x === "--new") a.sort = 1;
    else if (x === "--rand") a.sort = 3;
    else if (x === "--json") a.json = true;
    else if (x === "-o" || x === "--out") a.out = argv[++i];
    else if (!x.startsWith("-")) a.keyword = x;
  }
  return a;
}
(async () => {
  const a = parseArgs(process.argv.slice(2));
  if (!a.keyword) {
    console.error("用法: node hao_search.js <关键词> [-p 页码] [-n 数量] [--hot|--new|--rand] [--json] [-o 文件]\n  哲风壁纸 haowallpaper.com，原图直链 + MP4 动图");
    process.exit(1);
  }
  try {
    let all = [], page = a.page;
    while (all.length < a.n) {
      const rows = Math.min(30, a.n - all.length + 5);
      const list = await fetchList(page, rows, a.sort);
      if (!list.length) break;
      all = all.concat(list.map(fmt));
      page++;
      if (page - a.page > 25) break;
    }
    all = all.slice(0, a.n);
    const text = JSON.stringify(all, null, 2);
    if (a.out) { fs.writeFileSync(a.out, text, "utf8"); console.error("已写入 " + a.out + " (" + all.length + " 条)"); }
    else if (a.json) console.log(text);
    else {
      const sortName = { 1: "最新", 2: "最热", 3: "随机" }[a.sort] || a.sort;
      console.log("哲风壁纸 [" + a.keyword + "] " + all.length + " 条 | 排序: " + sortName);
      console.log("-".repeat(70));
      all.forEach((it, i) => {
        console.log((i + 1) + ". [" + it.size + " " + it.fileMb + "] 下载" + it.down + " 赞" + it.fav);
        console.log("   标签: " + it.desc.slice(0, 60));
        console.log("   " + it.imgUrl);
      });
      if (a.out) fs.writeFileSync(a.out, text, "utf8");
    }
  } catch (e) { console.error("失败: " + e.message); process.exit(1); }
})();
