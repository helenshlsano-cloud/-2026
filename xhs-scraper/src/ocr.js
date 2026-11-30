#!/usr/bin/env node
/**
 * 识别帖子图片里的文字
 *
 *   node src/ocr.js                       # 用 Claude 识别（准确，花 token；需要 ANTHROPIC_API_KEY）
 *   node src/ocr.js --engine local        # 本地 Tesseract 识别（免费，花体字/艺术字效果较差）
 *
 * 结果：每个帖子文件夹下的 图片文字.txt 和 ocr.json；之后运行 catalog 会把图片文字一起用于分类、摘要和目录。
 * 已识别过的图片会跳过（按图片内容和识别方式缓存），重复运行不重复花 token。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const a = { in: 'output', engine: 'claude', model: 'claude-opus-5-5', effort: 'low', maxSide: 1024, perCall: 6, maxImages: 0, concurrency: 3, force: false, langPath: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--in': a.in = v; i++; break;
      case '--engine': a.engine = v; i++; break;
      case '--model': a.model = v; i++; break;
      case '--effort': a.effort = v; i++; break;
      case '--max-side': a.maxSide = +v; i++; break;
      case '--per-call': a.perCall = Math.max(1, +v); i++; break;
      case '--max-images': a.maxImages = +v; i++; break;
      case '--concurrency': a.concurrency = Math.max(1, +v); i++; break;
      case '--force': a.force = true; break;
      case '--lang-path': a.langPath = path.resolve(v); i++; break;
      default: console.error(`未知参数: ${k}`); process.exit(1);
    }
  }
  if (!['claude', 'local'].includes(a.engine)) { console.error('--engine 只能是 claude 或 local'); process.exit(1); }
  return a;
}

const log = (...m) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}]`, ...m);
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

// ---------------- 图片缩小（省 token）----------------
let browser, resizeReady;
async function shrink(buf, maxSide) {
  // 并发调用共用同一个浏览器（用 Promise 保证只启动一次）
  resizeReady = resizeReady || (async () => { browser = await require('playwright').chromium.launch(); return browser.newPage(); })();
  const resizePage = await resizeReady;
  const b64 = await resizePage.evaluate(async ({ data, maxSide }) => {
    const img = new Image();
    img.src = `data:image/jpeg;base64,${data}`;
    await img.decode();
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85).split(',')[1];
  }, { data: buf.toString('base64'), maxSide });
  return b64;
}

// ---------------- Claude 识别 ----------------
let client;
const tokenUse = { in: 0, out: 0 };
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['images'],
  properties: { images: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['i', 'text'], properties: { i: { type: 'integer' }, text: { type: 'string' } } } } },
};
async function claudeOCR(opt, items) {
  if (!client) client = new (require('@anthropic-ai/sdk').default)({ maxRetries: 4 });
  const content = [];
  for (let i = 0; i < items.length; i++) {
    content.push({ type: 'text', text: `[${i}]` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await shrink(items[i].buf, opt.maxSide) } });
  }
  content.push({ type: 'text', text: '逐张转录以上每张图片里的文字，保持原有分行和顺序；按阅读顺序排列，表格用「｜」分隔各列。忽略平台水印（如「小红书号」「@用户名」水印）。图片里没有文字的，text 填空字符串。不要描述画面，也不要补充图片中没有的内容。' });
  const stream = client.beta.messages.stream({
    model: opt.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: opt.effort, format: { type: 'json_schema', schema: SCHEMA } },
    system: '你是精确的中文 OCR 工具，只做文字转录。',
    messages: [{ role: 'user', content }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') throw new Error(`模型拒绝处理：${msg.stop_details?.category || ''}`);
  if (msg.stop_reason === 'max_tokens') throw new Error('输出超长被截断，请调小 --per-call');
  const u = msg.usage;
  tokenUse.in += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  tokenUse.out += u.output_tokens || 0;
  const r = JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  const out = items.map(() => '');
  for (const x of r.images) if (x.i >= 0 && x.i < items.length) out[x.i] = x.text.trim();
  return out;
}

// ---------------- 本地识别 ----------------
let worker;
async function localOCR(opt, items) {
  // 首次运行会从网络下载中文语言包（约 2MB）；下载慢时可用 --lang-path 指向本地存放 chi_sim.traineddata.gz 的目录
  if (!worker) worker = await require('tesseract.js').createWorker(['chi_sim', 'eng'], 1, opt.langPath ? { langPath: opt.langPath, cachePath: opt.langPath } : {});
  const out = [];
  for (const it of items) {
    const { data } = await worker.recognize(it.buf);
    // Tesseract 会在中文字之间插空格，去掉
    out.push(data.text.replace(/(?<=[一-鿿，。！？、；：“”（）])[ \t]+(?=[一-鿿，。！？、；：“”（）])/g, '').replace(/\n{3,}/g, '\n\n').trim());
  }
  return out;
}

// ---------------- 主流程 ----------------
(async () => {
  const opt = parseArgs(process.argv);
  if (opt.engine === 'claude' && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('未设置 ANTHROPIC_API_KEY。请设置后重试，或用 --engine local 本地免费识别。');
    process.exit(1);
  }
  const engineTag = opt.engine === 'claude' ? `claude:${opt.model}:${opt.maxSide}` : 'local:tesseract';
  const dirs = fs.readdirSync(opt.in, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(opt.in, d.name, 'images'))).map((d) => d.name);

  // 收集待识别图片
  const jobs = []; // {dir, cache, items:[{file, buf, hash}]}
  let total = 0, cached = 0;
  for (const dir of dirs) {
    const base = path.join(opt.in, dir);
    const cf = path.join(base, 'ocr.json');
    const cache = fs.existsSync(cf) && !opt.force ? JSON.parse(fs.readFileSync(cf, 'utf8')) : { images: {} };
    let files = fs.readdirSync(path.join(base, 'images')).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
    if (opt.maxImages > 0) files = files.slice(0, opt.maxImages);
    const items = [];
    for (const f of files) {
      const rel = `images/${f}`, buf = fs.readFileSync(path.join(base, rel)), hash = md5(buf);
      total++;
      const c = cache.images[rel];
      if (c && c.hash === hash && c.engine === engineTag) { cached++; continue; }
      items.push({ file: rel, buf, hash });
    }
    jobs.push({ dir, base, cf, cache, files, items });
  }
  const todo = jobs.reduce((s, j) => s + j.items.length, 0);
  log(`共 ${dirs.length} 个帖子、${total} 张图片；已识别 ${cached} 张，本次需识别 ${todo} 张（${opt.engine === 'claude' ? opt.model : '本地 Tesseract'}）`);

  const finish = (j) => {
    // 只保留当前仍存在的图片，按顺序写出 图片文字.txt
    const images = {};
    for (const f of j.files) if (j.cache.images[`images/${f}`]) images[`images/${f}`] = j.cache.images[`images/${f}`];
    fs.writeFileSync(j.cf, JSON.stringify({ images }, null, 2));
    const txt = Object.entries(images).filter(([, v]) => v.text).map(([k, v]) => `【${path.basename(k)}】\n${v.text}`).join('\n\n');
    fs.writeFileSync(path.join(j.base, '图片文字.txt'), txt || '（图片中没有识别到文字）');
  };

  // 分批：Claude 每次请求放同一帖子的若干张图；本地逐张
  const calls = [];
  for (const j of jobs) {
    if (!j.items.length) { finish(j); continue; }
    const step = opt.engine === 'claude' ? opt.perCall : j.items.length;
    for (let s = 0; s < j.items.length; s += step) calls.push({ j, items: j.items.slice(s, s + step) });
  }
  const pending = new Map(jobs.map((j) => [j, Math.ceil(j.items.length / (opt.engine === 'claude' ? opt.perCall : Math.max(1, j.items.length)))]));
  let next = 0, done = 0, failed = 0;
  const conc = opt.engine === 'claude' ? opt.concurrency : 1;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (next < calls.length) {
      const { j, items } = calls[next++];
      try {
        const texts = opt.engine === 'claude' ? await claudeOCR(opt, items) : await localOCR(opt, items);
        items.forEach((it, i) => { j.cache.images[it.file] = { hash: it.hash, engine: engineTag, text: texts[i] }; });
      } catch (e) { failed += items.length; log(`✘ ${j.dir} 识别失败：${e.message}`); }
      done += items.length;
      pending.set(j, pending.get(j) - 1);
      if (pending.get(j) === 0) finish(j);
      log(`识别进度 ${done}/${todo}`);
    }
  }));

  if (worker) await worker.terminate();
  if (browser) await browser.close();
  if (opt.engine === 'claude') log(`本次用量：输入约 ${tokenUse.in} tokens，输出约 ${tokenUse.out} tokens`);
  log(`完成${failed ? `，${failed} 张失败（重新运行会只重试失败的）` : ''}。结果在各帖子文件夹的 图片文字.txt`);
})().catch((e) => { console.error(e); process.exit(1); });
