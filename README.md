# NovelCatcher · 网络小说抓取工具

一个通用的网络小说搜索与提取脚本：输入书名即可搜索、下载整本小说，并自动合并为干净、排版整洁的 TXT 文件。

本项目从两次实战（《夺嫡在嘉靖朝》《仙业》全文抓取）中归纳整理而来，专门处理小说站常见的反爬机制，开箱即用。

---

## ✨ 功能特性

- 🔍 **书名搜索**：输入书名自动搜索，多结果时智能选取最佳匹配
- 📥 **整本下载**：抓取完整目录并下载全部章节正文
- 📄 **一键合并**：自动合并为带章节标题的 TXT 文件
- 🧹 **正文清理**：去除广告水印、域名水印、转码提示、emoji 页脚等杂质
- ⚡ **断点续传**：下载进度持久化缓存，中断后重跑自动跳过已下章节
- 🔄 **多镜像容错**：主站故障时自动切换镜像站重试
- 🔧 **可模块化复用**：导出核心函数，可集成到自己的代码中

---

## 🛠️ 解决的技术难题

小说站（以第六小说 `liuxs.cc` 为例）部署了多重反爬机制，本脚本逐一突破：

| 难题 | 解决方案 |
|------|---------|
| **搜索反机器人验证** | 搜索接口返回带倒计时的 JS 验证页。脚本提取页内硬编码的加密 cookie（`is_human`，需反转义 JSON 的 `\/`），**固定同一 host** 完成取值与请求 |
| **Cloudflare 拦截** | 章节正文页默认返回 403。用完整浏览器请求头（`Sec-Fetch-*`、`Upgrade-Insecure-Requests` 等）模拟真实浏览器，稳定获取 200 |
| **主站偶发 502** | 自动轮询镜像站 `sg/tw/hk.liuxs.cc`，单站失败自动切换 |
| **编码不一致** | 自动检测 UTF-8 / GBK（含替换符 `�` 时回退 GBK） |
| **目录章号重复** | 部分书目录页末尾夹杂重复旧章节，按章号去重，保留正序主体 |
| **正文杂质** | 移除域名水印（如 `tw.emcszyg.com`）、转码失败提示、`👉` emoji 页脚、省略号分隔符；剔除正文首行重复的章号标记 |

---

## 📦 安装

需要 [Node.js](https://nodejs.org/)（建议 v16+）。

```bash
git clone https://github.com/JoJohanse/NovelCatcher.git
cd NovelCatcher
npm install
```

依赖仅两个轻量包：
- [`node-fetch@2`](https://www.npmjs.com/package/node-fetch) — HTTP 请求
- [`iconv-lite`](https://www.npmjs.com/package/iconv-lite) — GBK 编码解码

---

## 🚀 使用方法

### 基本用法

```bash
# 搜索书名并下载全书（自动选最佳匹配）
node novel-fetcher.js 仙业

# 已知书ID时跳过搜索
node novel-fetcher.js 仙业 --book 534505

# 指定输出文件名
node novel-fetcher.js 仙业 --out 我的仙业.txt
```

### 参数说明

| 参数 | 说明 |
|------|------|
| `<书名>` | 必填，用于搜索。多个结果时自动选取完全匹配或最接近的 |
| `--book <ID>` | 跳过搜索，直接用书ID（站点的数字ID） |
| `--out <路径>` | 指定输出文件路径，默认 `<书名>.txt` |

### 输出文件

- `<书名>.txt` —— 合并好的全书正文（UTF-8 编码，章节标题 + 正文）
- `.novel-cache/<书ID>_contents.json` —— 正文缓存（支持断点续传）

---

## 🧪 实测验证

脚本已通过完整的端到端测试：

| 测试用例 | 结果 |
|---------|------|
| 搜索《剑来》→ 47 个结果，精准选中同名书 | ✅ 验证搜索验证破解 + 模糊匹配 |
| 搜索《仙业》→ 下载 705 章 → 合并（约 306 万字） | ✅ 全链路通畅 |
| 搜索《诡秘之主》→ 269 章 → 合并（约 86 万字） | ✅ 章号 1-269 连续、广告残留 0 |
| 目录去重（《剑来》1218 章）| ✅ 末尾重复旧章节已过滤 |
| 缓存残留清理 | ✅ mergeToTxt 防御性二次清理，emoji/水印残留 0 |

---

## 📖 作为模块复用

脚本导出了核心函数，可在自己的代码中灵活调用：

```js
const nf = require('./novel-fetcher.js');

// 1. 搜索
const results = await nf.searchBook('仙业');        // [{id, title}, ...]
const best = nf.pickBest(results, '仙业');

// 2. 抓目录
const chapters = await nf.fetchToc(best.id);         // [{id, title, num}, ...]

// 3. 下载（带断点续传）
let cache = await nf.downloadAll(best.id, chapters, 'cache.json');
cache = await nf.retryFailed(best.id, chapters, 'cache.json');

// 4. 合并
nf.mergeToTxt('仙业', '鹓扶君', chapters, cache, '仙业.txt');
```

### 可用函数

| 函数 | 说明 |
|------|------|
| `searchBook(name)` | 搜索书名，返回结果列表 `[{id, title}]` |
| `pickBest(results, query)` | 从搜索结果中选最佳匹配 |
| `fetchToc(bookId)` | 抓取完整目录，返回章节列表（含去重后的章号） |
| `downloadAll(bookId, chapters, cacheFile)` | 并发下载全部章节，支持断点续传 |
| `retryFailed(bookId, chapters, cacheFile)` | 单线程重试所有失败章节 |
| `mergeToTxt(name, author, chapters, cache, outFile)` | 合并为 TXT 文件 |
| `extractContent(html)` | 从章节 HTML 提取并清理正文行 |
| `robustGet(path, opts)` | 带超时/重试/镜像轮询的 HTTP GET |

---

## ⚙️ 配置

脚本顶部可调整的配置项：

```js
const HOSTS = ['www.liuxs.cc', 'sg.liuxs.cc', 'tw.liuxs.cc', 'hk.liuxs.cc'];
const CONCURRENCY = 6;          // 并发下载数
const PER_REQ_DELAY = 120;      // 单请求间隔(ms)，降低触发限频
const CACHE_DIR = '.novel-cache';
```

---

## ⚠️ 注意事项与局限

1. **适用站点**：当前针对第六小说 (`liuxs.cc`) 系站点设计。其它小说站的结构、反爬机制不同，需相应改造（搜索/目录/正文的选择器、编码、验证方式）。

2. **VIP 付费章节**：该站的 VIP 付费章节视采集情况而定。有的书（如《仙业》）VIP 章节完整收录；有的书（如《夺嫡在嘉靖朝》）VIP 章节只有预览。**脚本无法绕过正版付费墙**。

3. **超长篇目录**：部分超长篇的目录页可能分页，当前脚本未处理多页目录（适用单页完整目录的书籍）。

4. **版权声明**：本工具仅供学习交流与技术研究使用。下载的小说版权归原作者所有，请支持正版，通过 [起点中文网](https://www.qidian.com/)、[QQ阅读](https://book.qq.com/) 等正版平台阅读。

---

## 📁 项目结构

```
NovelCatcher/
├── novel-fetcher.js          # 主脚本（搜索+下载+合并）
├── novel-fetcher.README.md   # 技术细节文档
├── package.json              # 依赖配置
└── README.md                 # 本文档
```

---

## 📜 许可证

MITNC-1.0（MIT + NO CLAUDE）— 见 [LICENSE](LICENSE)。
