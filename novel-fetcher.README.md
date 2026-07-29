# novel-fetcher.js — 通用网络小说搜索与提取脚本

从第六小说 (liuxs.cc) 搜索并下载整本网络小说，合并为干净的 TXT 文件。

## 依赖安装

```bash
npm install node-fetch@2 iconv-lite
```

## 用法

```bash
# 搜索书名并下载全书（自动选最佳匹配）
node novel-fetcher.js 仙业

# 已知书ID时跳过搜索
node novel-fetcher.js 仙业 --book 534505

# 指定输出文件名
node novel-fetcher.js 仙业 --out 我的仙业.txt
```

## 输出

- `<书名>.txt` —— 合并好的全书正文（UTF-8，章节标题 + 正文）
- `.novel-cache/<书ID>_contents.json` —— 正文缓存（支持断点续传，中断后重跑会跳过已下章节）

## 选项说明

| 参数 | 说明 |
|------|------|
| `<书名>` | 必填，用于搜索。多个结果时自动选取完全匹配或最接近的 |
| `--book <ID>` | 跳过搜索，直接用书ID（第六小说的数字ID） |
| `--out <路径>` | 指定输出文件路径，默认 `<书名>.txt` |

## 它解决了哪些问题（关键技术）

本脚本基于两次实战（《夺嫡在嘉靖朝》《仙业》）归纳，专门处理第六小说站的几个反爬机制：

1. **搜索反机器人验证破解**：搜索接口返回带倒计时的 JS 验证页。脚本提取页内硬编码的加密 cookie 值（`is_human`，注意需反转义 JSON 的 `\/`），带上 cookie 重新请求即通过。**关键：cookie 值每个 host 不同，必须用同一 host 完成取值和请求。**

2. **Cloudflare 拦截绕过**：章节正文页默认返回 403。脚本用完整浏览器请求头（`Sec-Fetch-Dest/Mode/Site/User`、`Upgrade-Insecure-Requests`、`Accept` 等）模拟真实浏览器，稳定获取 200。

3. **多镜像容错**：主站 `www.liuxs.cc` 偶发 502 故障。脚本自动轮询镜像站 `sg/tw/hk.liuxs.cc`，单站失败自动切换。

4. **编码自适应**：自动检测 UTF-8 / GBK（含替换符时回退 GBK）。

5. **目录去重**：部分书目录页末尾夹杂重复旧章节，脚本按章号去重，保留正序主体。

6. **正文清理**：移除域名水印（如 `tw.emcszyg.com`）、转码失败提示、省略号分隔符、站内广告；剔除正文首行重复的章号标记。

7. **断点续传**：下载结果写入 JSON 缓存，中断后重跑自动跳过已下章节；下载完成后自动单线程重试所有失败章节。

## 作为模块复用

脚本导出了核心函数，可在自己的代码里调用：

```js
const nf = require('./novel-fetcher.js');

// 搜索
const results = await nf.searchBook('仙业');        // [{id,title}, ...]
const best = nf.pickBest(results, '仙业');

// 抓目录
const chapters = await nf.fetchToc(best.id);         // [{id,title,num}, ...]

// 下载（带断点续传）
const cache = await nf.downloadAll(best.id, chapters, 'cache.json');
const cache2 = await nf.retryFailed(best.id, chapters, 'cache.json');

// 合并
nf.mergeToTxt('仙业', '鹓扶君', chapters, cache2, '仙业.txt');
```

## 局限

- **仅适用第六小说 (liuxs.cc) 系站点**。其它小说站的结构、反爬机制不同，需相应改造（搜索/目录/正文的选择器、编码、验证方式）。
- 该站的 VIP 付费章节视采集情况而定：有的书（如《仙业》）VIP 章节完整收录；有的书（如《夺嫡在嘉靖朝》）VIP 章节只有预览。脚本无法绕过正版付费墙。
- 部分超长篇目录页可能有分页（本脚本当前未处理多页目录，适用于单页完整目录的书籍）。
