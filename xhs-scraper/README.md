# xhs-scraper：小红书资料抓取与研究整理

步骤：
1. `npm run scrape`：抓取帖子。文字直接取自页面数据（不 OCR，零 token），原图下载为 JPG，另存首屏截图，评论（含楼中楼）存为表格。
2. （可选）`npm run ocr`：识别图片里的文字，结果会并入后面的分类、摘要和目录。
3. `npm run catalog`：按 `research.json` 里的研究分类整理，生成帖子目录（标题、摘要、URL、评论数）和与研究相关的评论分类表。
4. （可选）`npm run analyze`：自动归纳话题，并把意思相近的评论归成观点分组。

## 安装（在自己电脑上，需要 Node.js 18+）

```bash
cd xhs-scraper
npm run setup        # 安装依赖 + Chromium
npm run login        # 弹出浏览器，扫码登录后回终端按回车（登录态会保存，只需一次）
```

## 第一步：抓取

**方式一：按链接列表抓**（把链接或 App 的「复制链接」分享文案逐行粘到 `urls.txt`，格式见 `urls.example.txt`）

```bash
node src/scrape.js --urls urls.txt
```

**方式二：按关键词搜索后抓**

```bash
node src/scrape.js --keyword 复原妆造 --limit 50 --sort popularity_descending
```

两者可同时使用。已经抓过的帖子会自动跳过，可以随时追加链接重跑。

每个帖子一个文件夹 `output/<笔记ID>/`：

| 文件 | 内容 |
|---|---|
| `text.txt` | 标题、作者、发布时间、链接、访问时间、互动数据、标签、正文（直接取自页面数据） |
| `images/01.jpg …` | 帖子原图（视频帖为封面） |
| `note.png` | 帖子首屏截图（图片 + 文字的原貌） |
| `comments.json` | 评论原始数据（含楼中楼）；运行第二步后生成 `评论.xlsx` |
| `note.json` | 帖子结构化数据 |

汇总：`output/notes.csv`、`output/comments.csv`；失败的链接记在 `output/failed.json`。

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
| `--no-images` | | 不下载原图 |
| `--render` | | 额外生成「正文 + 评论」长图 |
| `--force` | | 重新抓取已抓过的帖子 |
| `--out <目录>` | output | 输出目录 |

## 识别图片里的文字（可选，在第一步之后、第二步之前运行）

```bash
npm run ocr          # Claude 识别：准确，能识别手写体、花字和排版复杂的图，按图片计 token
npm run ocr:local    # 本地 Tesseract：免费、不联网（首次需下载约 2MB 中文语言包），艺术字/花字常有错字
```

- 结果写入每个帖子文件夹的 `图片文字.txt`（按图片分段）和 `ocr.json`。
- 之后运行 `npm run catalog` 会自动使用图片文字：参与分类和写摘要，并出现在「帖子目录」表的「图片文字」列和 `目录.html` 的帖子卡片里。
- 已识别的图片会跳过，新抓的帖子再运行时只识别新图片。

**省 token 的做法（Claude 引擎）：**
- 图片先缩小到长边 1024 像素再发送（`--max-side` 可调），一张约 1000 多 token；
- 同一帖子的多张图片在一次请求里识别（`--per-call`，默认 6 张）；
- 只要求原样转录文字，不描述画面；
- `--max-images 3` 只识别每帖前 3 张（通常文字集中在前几张）；
- `--model claude-haiku-5-5` 价格低很多，适合文字清晰的图片。

| 参数 | 默认 | 说明 |
|---|---|---|
| `--engine claude\|local` | claude | 识别引擎 |
| `--max-images <n>` | 全部 | 每个帖子最多识别几张 |
| `--max-side <px>` | 1024 | 发送前缩小到的长边像素，字很小时可调到 1568 |
| `--per-call <n>` | 6 | 每次请求的图片数 |
| `--model <id>` | claude-opus-5-5 | 模型 |
| `--effort` | low | 模型推理力度 |
| `--concurrency <n>` | 3 | 并发请求数 |
| `--force` | | 忽略缓存全部重新识别 |
| `--lang-path <目录>` | | 本地引擎：语言包下载慢时，手动下载 `chi_sim.traineddata.gz`、`eng.traineddata.gz` 放到该目录 |

## 第二步：按研究兴趣整理（目录 + 相关评论）

**先编辑 `research.json`：**
- `research`：用几句话写你的论文题目和研究问题，模型据此判断哪些评论与研究相关；
- `comment_rule`：哪些评论算相关，哪些不算；
- `categories`：分类树，可以任意增删、多级嵌套。每个分类可写 `desc`（说明，帮助模型判断）和 `keywords`（离线模式使用的关键词）。

默认分类：
```
妆造相关
├─ 汉服
│  └─ 复原妆造
├─ 新中式
├─ 混搭
│  ├─ 汉洋混搭
│  └─ 汉服日常
└─ 和服改造
   └─ 正绢
摄影
└─ 旅拍
```
帖子没有合适的小类时会归到上一级，比如归到「汉服」本身。

**然后运行：**
```bash
export ANTHROPIC_API_KEY=你的key
npm run catalog                # Claude 分类 + 写摘要
npm run catalog:offline        # 或者零 token：按关键词分类，摘要取正文开头
```

**输出 `output/research/`：**

| 文件 | 内容 |
|---|---|
| `研究资料汇总.xlsx` → 「帖子目录」 | 按分类排序：大类/中类/小类、其他相关分类、标题（可点击）、内容摘要、URL、评论数（平台/已抓/相关）、点赞、收藏、作者、发布时间、访问时间、整理时间、图片数、本地文件夹 |
| `研究资料汇总.xlsx` → 「相关评论（按分类）」 | 只含与研究相关的评论，按分类排序、组内按点赞排序，附帖子 URL、访问时间和整理时间 |
| `研究资料汇总.xlsx` → 「全部评论」 | 所有评论，带相关分类列 |
| `目录.html` | 左侧是分类树目录，每个分类下列出帖子卡片（首图缩略图、摘要、链接）和该分类的相关评论 |
| `目录.md` | Markdown 版目录，可贴进论文笔记 |
| `<笔记ID>/评论.xlsx` | 该帖子的评论表 |

**访问时间：** 即抓取该帖子的时间，记录在 `note.json` 的 `scraped_at`，用于论文引用（如「[访问日期]」）。用 `--force` 重抓时会更新。功能加入前抓取的旧数据没有这条记录，用文件保存时间代替。

**整理时间：** 即该帖子（或它的新评论）被分类整理的时间，单独一列。重复运行时，没有变化的帖子保留原来的整理时间；新增评论、修改 `research.json` 或重新识别图片文字后会更新。`目录.md` 和 `目录.html` 开头另有本次生成目录的时间。

**省 token 的设计：**
- 文字直接从页面数据读取，不截图再识别；图片只保存，不发给模型。
- 只发送标题、正文、标签和评论文字；每批 25 篇帖子、300 条评论；模型只返回相关评论的编号和分类编号。
- 默认 `--effort low`。
- 结果缓存在各帖子文件夹的 `research_cache.json`：之后新增帖子再运行，只处理新内容。修改 `research.json` 后会全部重新分类。
- 每次运行结束会打印本次 token 用量。

参数：`--model <id>`（默认 claude-opus-5-5，例如 `--model claude-haiku-5-5` 更便宜）、`--effort low|medium|high`、`--post-batch`、`--comment-batch`、`--concurrency`、`--config <文件>`、`--in <目录>`。

## 第三步（可选）：自动话题 + 相似评论观点分组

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
