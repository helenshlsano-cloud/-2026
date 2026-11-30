# xhs-scraper：小红书笔记 + 评论批量抓取与分析

两步：`npm run scrape` 抓取图文和评论（截图 + 数据），`npm run analyze` 按话题分类并把相似评论归组。

用真实浏览器（登录你自己的账号）批量打开笔记，输出：

| 文件 | 内容 |
|---|---|
| `output/<笔记ID>/note.png` | 笔记原貌截图 |
| `output/<笔记ID>/comments.png`（或 `_1/_2…`） | 笔记正文 + 全部评论（含楼中楼）渲染长图，每 40 条一级评论一张 |
| `output/<笔记ID>/note.json` / `comments.json` | 结构化原始数据 |
| `output/notes.csv` | 所有笔记汇总（标题、正文、作者、点赞/收藏/评论/分享数、标签、图片链接） |
| `output/comments.csv` | 所有评论汇总（含回复、点赞、时间、IP 属地），Excel 直接打开不乱码 |
| `output/failed.json` | 失败的链接和原因 |

原理：监听页面自己发出的笔记 / 评论 / 搜索接口响应来拿数据，不逆向签名，稳定性高。

## 安装（在自己电脑上，需要 Node.js 18+）

```bash
cd xhs-scraper
npm run setup        # 安装依赖 + Chromium
npm run login        # 弹出浏览器，扫码登录后回终端按回车（登录态会保存，只需一次）
```

## 使用

**方式一：按链接列表抓**（把链接或 App 的「复制链接」分享文案逐行粘到 `urls.txt`，格式见 `urls.example.txt`）

```bash
node src/scrape.js --urls urls.txt
```

**方式二：按关键词搜索后抓**

```bash
node src/scrape.js --keyword 露营装备 --limit 50 --sort popularity_descending
```

两者可同时使用。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--urls <文件>` | | 笔记链接列表 |
| `--keyword <词>` | | 搜索关键词 |
| `--limit <n>` | 20 | 关键词模式抓取笔记数 |
| `--sort <方式>` | general | `general` 综合 / `time_descending` 最新 / `popularity_descending` 最热 |
| `--max-comments <n>` | 200 | 每条笔记最多抓多少条一级评论 |
| `--no-replies` | | 不展开楼中楼（更快） |
| `--concurrency <n>` | 2 | 同时打开的笔记数 |
| `--delay <a-b>` | 2000-5000 | 每条笔记之间的随机间隔（毫秒） |
| `--headless` | | 不显示浏览器窗口 |
| `--no-screenshot` | | 不截笔记原图 |
| `--no-render` | | 不生成评论长图 |
| `--out <目录>` | output | 输出目录 |

## 第二步：按话题分类 + 相似评论归类

抓取完成后运行：

```bash
export ANTHROPIC_API_KEY=你的key      # Windows PowerShell: $env:ANTHROPIC_API_KEY="你的key"
npm run analyze
```

流程：
1. 把所有笔记（标题 + 正文 + 标签）交给 Claude，自动归纳出若干话题，每篇笔记归入一个话题；
2. 对每个话题下所有笔记的评论（含楼中楼），把意思相近的评论归为同一个「观点分组」，比如“求链接”“问价格”“吐槽太贵”“营地要不要预约”，每组带一句话总结和情感倾向（正面/负面/中性/混合）；
3. 分组按评论数排序，组内按点赞排序。

输出到 `output/analysis/`：

| 文件 | 内容 |
|---|---|
| `report.html` | 可浏览的报告：话题导航 → 话题下的笔记（带截图缩略图）→ 各观点分组及代表评论，可展开全部 |
| `report.md` | 同内容的 Markdown 版，方便贴到文档里 |
| `comments_clustered.csv` | 每条评论附带「话题、观点分组、情感」列，可在 Excel 里筛选或透视 |
| `analysis.json` | 完整结构化结果 |

常用参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--topics "装备,营地,穿搭"` | 自动归纳 | 指定话题列表，笔记只分到这些话题里（不符合的进「其他」） |
| `--max-topics <n>` | 12 | 自动归纳时最多多少个话题 |
| `--batch <n>` | 300 | 每次交给模型归类的评论数，评论很多时分批处理并合并分组 |
| `--concurrency <n>` | 3 | 同时分析的话题数 |
| `--effort <low/medium/high>` | medium | 分析的仔细程度，`low` 更快更省，`high` 更细致 |
| `--model <id>` | claude-opus-5-5 | 使用的模型 |
| `--offline` | | 不调用 API：按标签分话题，按文字重合度合并评论，只能合并字面相近的评论（如多条“求链接”），不能识别“多少钱”和“价格多少”是同一个意思 |
| `--in <目录>` | output | 抓取结果所在目录 |

费用参考：几十篇笔记、几千条评论通常在几美元以内，用 `--effort low` 可以进一步降低。

## 提速建议与注意

- 最快组合：`--concurrency 3 --no-replies --max-comments 100 --delay 1000-2000`。
- 并发太高或间隔太短容易触发滑块验证或被限流，建议并发不超过 3。遇到验证时去掉 `--headless`，在弹出的窗口里手动完成，再重跑 `failed.json` 里的链接。
- 网页链接必须带 `xsec_token`（从搜索结果或分享得到的链接都会带），否则会打不开。App 分享的 `xhslink.com` 短链可以直接用。
- 登录态失效时重新执行 `npm run login`。
- 页面改版导致抓不到评论时，检查 `src/scrape.js` 里的选择器（`.note-scroller`、`.show-more`、`#noteContainer`）。
- 请只抓取用于个人研究或分析的公开内容，控制频率，并遵守小红书用户协议和相关法律，不要大规模采集或传播他人个人信息。
