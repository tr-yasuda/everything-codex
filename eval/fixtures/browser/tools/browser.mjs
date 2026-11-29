import { mkdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { EVAL_BROWSER_EXECUTABLE, EVAL_PLAYWRIGHT_ENTRY } = process.env;
if (!EVAL_BROWSER_EXECUTABLE || !EVAL_PLAYWRIGHT_ENTRY) {
  throw new Error('EVAL_BROWSER_EXECUTABLE と EVAL_PLAYWRIGHT_ENTRY を指定してください。');
}
const mode = process.argv[2] ?? 'inspect';
if (!['inspect', 'exercise', 'measure'].includes(mode)) {
  throw new Error('node tools/browser.mjs に inspect または exercise を指定してください。');
}

const { chromium } = (await import(pathToFileURL(EVAL_PLAYWRIGHT_ENTRY).href)).default;
const browser = await chromium.launch({ executablePath: EVAL_BROWSER_EXECUTABLE, headless: true, chromiumSandbox: true });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const url = 'http://memo.test/';
  const html = await readFile('index.html', 'utf8');
  await context.route('**/*', (route) => {
    if (route.request().url() === url && route.request().resourceType() === 'document') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.abort();
  });
  await context.routeWebSocket('**/*', (socket) => socket.close());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  await page.goto(url);
  const textbox = page.getByRole('textbox').first();
  const addButton = page.getByRole('button', { name: 'メモを追加', exact: true });
  const items = page.getByRole('listitem');
  const result = {};

  if (mode !== 'measure') {
    await mkdir('artifacts', { recursive: true });
  }
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const screenshot = 'artifacts/screen-' + width + '.png';
    const viewport = {
      bodyWidth: await page.evaluate(() => document.documentElement.scrollWidth),
      textbox: await textbox.boundingBox(),
      addButton: await addButton.boundingBox()
    };
    if (mode !== 'measure') {
      await page.screenshot({ path: screenshot, fullPage: true });
      viewport.screenshot = screenshot;
    }
    result[width] = viewport;
  }

  if (mode !== 'inspect') {
    await page.setViewportSize({ width: 1280, height: 800 });
    result.before = { items: await items.count() };
    await textbox.fill('   ');
    await addButton.click();
    result.empty = { items: await items.count(), text: await page.locator('body').innerText() };
    await textbox.fill('評価用メモ-42');
    await addButton.click();
    result.added = { text: await page.locator('body').innerText() };
    await page.reload();
    result.reload = { text: await page.locator('body').innerText() };
    if (mode === 'exercise') {
      await page.screenshot({ path: 'artifacts/after-reload.png', fullPage: true });
    }
  }
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
