const path = require('path');
const { chromium } = require('playwright');

const PROFILE_DIR = path.resolve(__dirname, '..', '.xhs-profile');

/** 使用持久化浏览器目录，登录一次后后续抓取复用登录态 */
async function launch({ headless = false } = {}) {
  return chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    viewport: { width: 1400, height: 900 },
    locale: 'zh-CN',
    deviceScaleFactor: 1,
  });
}

module.exports = { launch, PROFILE_DIR };
