const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { _electron: electron } = require('../backend/node_modules/playwright');

const root = path.resolve(__dirname, '..');
const executablePath = path.resolve(process.argv[2] || path.join(root, 'release/win-unpacked/DouyinCompass.exe'));
const stagingRoot = path.join(root, '.desktop-build');

async function main() {
  await fs.mkdir(stagingRoot, { recursive: true });
  const profile = await fs.mkdtemp(path.join(stagingRoot, 'smoke-profile-'));
  let app;
  async function launch() {
    app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], timeout: 45_000 });
    app.process().stdout?.on('data', (chunk) => process.stdout.write(chunk));
    app.process().stderr?.on('data', (chunk) => process.stderr.write(chunk));
    const window = await app.firstWindow({ timeout: 35_000 });
    await window.getByPlaceholder('请输入账号').waitFor({ timeout: 15_000 });
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile);
    const origin = new URL(window.url()).origin;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(`${origin}/api/auth/me`)).status, 403);
    await window.getByPlaceholder('请输入账号').fill('admin');
    await window.getByPlaceholder('请输入密码').fill('admin123');
    await window.getByRole('button', { name: '登录进入工作台' }).click();
    await window.waitForURL('**/compass', { timeout: 15_000 });
    await window.getByRole('button', { name: /未登录抖店/ }).waitFor();
    const navFits = await window.locator('.nav-right').evaluate((node) =>
      node.getBoundingClientRect().right <= document.documentElement.clientWidth);
    assert.equal(navFits, true, 'Account and collector controls must fit in the desktop window');
    return { window, origin };
  }

  async function request(window, url, { method = 'GET', body } = {}) {
    return window.evaluate(async ({ url, method, body }) => {
      const response = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${localStorage.getItem('compass_token')}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      return {
        status: response.status,
        body: response.headers.get('content-type')?.includes('json') ? await response.json() : null,
      };
    }, { url, method, body });
  }

  async function quit(origin) {
    await app.close();
    app = undefined;
    await assert.rejects(fetch(`${origin}/`, { signal: AbortSignal.timeout(2_000) }));
  }

  try {
    const { window, origin } = await launch();
    const status = await request(window, '/api/system/overview');
    assert.equal(status.status, 200);
    assert.equal(status.body.database.activeMode, 'local_pglite');
    assert.equal((await request(window, '/api/system/db/provision-and-sync', { method: 'POST' })).status, 403);
    const result = await request(window, '/api/products/register-batch', {
      method: 'POST', body: {
        sourceMode: 'demo', brandKeyword: 'desktop-smoke',
        items: [{ productId: 'desktop-smoke-item', title: 'Desktop smoke product', imageUrl: '', productUrl: '' }],
      },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.summary.insertedCount, 1);
    const exportFile = await window.evaluate(async () => {
      const response = await fetch('/api/products/export/excel', {
        headers: { Authorization: `Bearer ${localStorage.getItem('compass_token')}` },
      });
      return { status: response.status, signature: [...new Uint8Array(await response.arrayBuffer()).slice(0, 4)] };
    });
    assert.deepEqual(exportFile, { status: 200, signature: [80, 75, 3, 4] });
    await window.screenshot({ path: path.join(stagingRoot, 'desktop-smoke.png') });
    await quit(origin);

    const restarted = await launch();
    const overview = await request(restarted.window, '/api/system/overview');
    assert.equal(overview.body.counts.totalProducts, 1);
    await quit(restarted.origin);
    console.log('Packaged desktop passed: UI, local access guard, database isolation, registration, Excel export, restart persistence.');
  } finally {
    await app?.close().catch(() => {});
    const verified = await fs.realpath(profile);
    const expectedParent = path.join(await fs.realpath(root), '.desktop-build');
    if (path.dirname(verified).toLowerCase() === expectedParent.toLowerCase()) {
      await fs.rm(verified, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
