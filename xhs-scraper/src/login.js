// 打开浏览器，手动扫码登录小红书；登录态保存在 .xhs-profile/ 中
const readline = require('readline');
const { launch, PROFILE_DIR } = require('./browser');

(async () => {
  const ctx = await launch({ headless: false });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto('https://www.xiaohongshu.com/explore', { waitUntil: 'domcontentloaded' });
  console.log('请在打开的浏览器中扫码登录小红书。');
  console.log('登录成功并能正常浏览后，回到这里按【回车】保存登录态...');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((r) => rl.question('', r));
  rl.close();
  await ctx.close();
  console.log(`登录态已保存到 ${PROFILE_DIR}`);
})();
