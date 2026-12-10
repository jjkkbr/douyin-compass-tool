import { chromium, type BrowserContext, type Page } from 'playwright';
import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { createAlert } from '../services/alertService.js';
import { generatePlaceholderImageBuffer } from '../services/imageDedupService.js';

export interface CompassSearchParams {
  brandKeyword: string;
  categoryPath?: string;
  rankType?: string;
  timeRange?: string;
  brandType?: string;
  priceBand?: string;
  maxItems?: number;
  mode?: 'live' | 'demo';
}

export interface CompassRankItem {
  rankPosition: number;
  productId: string;
  title: string;
  imageUrl: string;
  productUrl: string;
  shopName: string;
  priceText: string;
  gmvRangeText: string;
  clickRangeText: string;
  salesRangeText: string;
  conversionRateText: string;
  originCity?: string;
  sales7dExact?: number | null;
  demoColorHex?: string;
}

export interface CollectorQueueStatus {
  busy: boolean;
  pendingCount: number;
  currentTask: string | null;
}

export interface CollectorStatus {
  browserOpen: boolean;
  loggedIn: boolean;
  currentUrl: string;
  accountHint: string;
  lastCheckedAt: string;
  requiresManualAction: boolean;
  manualActionReason?: string;
  queue?: CollectorQueueStatus;
}

const COMPASS_RANK_URL = 'https://compass.jinritemai.com/shop/chance/rank-product';
const COMPASS_LOGIN_URL = 'https://compass.jinritemai.com/login';

let browserContext: BrowserContext | null = null;
let mainPage: Page | null = null;
let queueTail: Promise<void> = Promise.resolve();
let pendingCount = 0;
let currentTask: string | null = null;

export function enqueueCollectorTask<T>(label: string, fn: () => Promise<T>): Promise<T> {
  pendingCount += 1;
  const task = queueTail.then(async () => {
    pendingCount -= 1;
    currentTask = label;
    try {
      return await fn();
    } finally {
      currentTask = null;
    }
  });
  queueTail = task.then(() => {}, () => {});
  return task;
}

function serializeCollectorTask<Args extends unknown[], Result>(label: string, fn: (...args: Args) => Promise<Result>) {
  return (...args: Args) => enqueueCollectorTask(label, () => fn(...args));
}
let cachedStatus: CollectorStatus = {
  browserOpen: false,
  loggedIn: false,
  currentUrl: '',
  accountHint: '',
  lastCheckedAt: new Date().toISOString(),
  requiresManualAction: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在 Windows 上强制解除后台进程继承的 SW_HIDE 隐藏窗口状态，并将受控浏览器置顶到屏幕最前端
 */
function bringBrowserWindowToForegroundOnWindows(): void {
  if (process.platform !== 'win32') return;
  const profileMarker = config.paths.browserProfileDir.replace(/\\/g, '\\\\');
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win32Show {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@
$procs = Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe' OR Name = 'chrome.exe'" | Where-Object { $_.CommandLine -like "*browser-profile*" }
$pids = @($procs | Select-Object -ExpandProperty ProcessId)
if ($pids.Count -gt 0) {
  [Win32Show]::EnumWindows({
    param($hWnd, $lParam)
    $wpid = 0
    [void][Win32Show]::GetWindowThreadProcessId($hWnd, [ref]$wpid)
    if ($pids -contains $wpid) {
      $cls = New-Object System.Text.StringBuilder 128
      [void][Win32Show]::GetClassName($hWnd, $cls, 128)
      $title = New-Object System.Text.StringBuilder 256
      [void][Win32Show]::GetWindowText($hWnd, $title, 256)
      if ($cls.ToString() -eq 'Chrome_WidgetWin_1' -and $title.ToString().Length -gt 0) {
        [void][Win32Show]::ShowWindow($hWnd, 5)
        [void][Win32Show]::ShowWindow($hWnd, 9)
        [void][Win32Show]::SetWindowPos($hWnd, [IntPtr](-1), 120, 70, 1360, 860, 0x0040)
        [void][Win32Show]::SetWindowPos($hWnd, [IntPtr](-2), 120, 70, 1360, 860, 0x0040)
        [void][Win32Show]::SetForegroundWindow($hWnd)
      }
    }
    return $true
  }, [IntPtr]::Zero) | Out-Null
}
`.trim();

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  exec(`powershell -NoProfile -EncodedCommand ${encoded}`, () => {});
  void profileMarker;
}

async function ensureBrowserPage(): Promise<Page> {
  if (browserContext && mainPage && !mainPage.isClosed()) {
    return mainPage;
  }

  if (browserContext) {
    await browserContext.close().catch(() => {});
    browserContext = null;
  }

  const launchOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
    headless: false,
    viewport: { width: 1460, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
  };

  if (config.browserChannel === 'msedge' || config.browserChannel === 'chrome') {
    launchOptions.channel = config.browserChannel;
  }

  browserContext = await chromium.launchPersistentContext(
    config.paths.browserProfileDir,
    launchOptions
  );

  browserContext.on('close', () => {
    browserContext = null;
    mainPage = null;
    cachedStatus.browserOpen = false;
    cachedStatus.loggedIn = false;
  });

  const pages = browserContext.pages();
  mainPage = pages.length > 0 ? pages[0] : await browserContext.newPage();
  cachedStatus.browserOpen = true;
  return mainPage;
}

/**
 * 等待抖音电商罗盘 SPA 页面完成路由鉴权与渲染，杜绝在重定向至 /login 前产生假阳性“已登录”误判
 */
async function waitForCompassSpaSettled(page: Page, maxWaitMs = 10000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const url = page.url();
    if (/\/login|passport|sso\.jinritemai|fxg\.jinritemai\.com\/login/i.test(url)) {
      await sleep(800);
      return;
    }

    const state = await page
      .evaluate(() => {
        const text = document.body?.innerText || '';
        const hasLoginForm =
          text.includes('扫码登录') ||
          text.includes('账号登录') ||
          text.includes('手机号登录') ||
          text.includes('邮箱登录') ||
          text.includes('请使用抖店或抖音');
        const hasCompassShell =
          (text.includes('市场') && text.includes('数据工厂')) ||
          text.includes('抖音商品') ||
          Boolean(document.querySelector('input[placeholder*="搜索"]'));
        return { hasLoginForm, hasCompassShell };
      })
      .catch(() => ({ hasLoginForm: false, hasCompassShell: false }));

    if (state.hasLoginForm) {
      return;
    }
    if (state.hasCompassShell) {
      // 再做一次 1s 稳定性确认，确保不是骨架屏闪现后跳走
      await sleep(1000);
      const afterUrl = page.url();
      if (!/\/login|passport|sso/i.test(afterUrl)) {
        return;
      }
      return;
    }

    await sleep(500);
  }
}

/**
 * 严格正向验证：必须同时满足 URL 不在登录页 且 页面已渲染出罗盘已登录导航/功能区，才判定为 loggedIn = true
 */
async function inspectPageAuthAndGuard(page: Page, waitSettle = false): Promise<CollectorStatus> {
  if (waitSettle) {
    await waitForCompassSpaSettled(page, 10000);
  }

  const url = page.url();
  const evalInfo = await page
    .evaluate(() => {
      const text = document.body?.innerText || '';
      const hasSearchInput = Boolean(document.querySelector('input[placeholder*="搜索"]'));
      const hasCompassNav =
        (text.includes('首页') && text.includes('市场')) ||
        text.includes('数据工厂') ||
        text.includes('商品榜单') ||
        hasSearchInput;
      const isLoginDom =
        (text.includes('扫码登录') && (text.includes('账号登录') || text.includes('邮箱登录') || text.includes('手机号登录'))) ||
        text.includes('请使用抖音或抖店') ||
        text.includes('请使用抖店App扫码') ||
        text.includes('登录抖店');
      const isCaptchaDom =
        text.includes('请完成下列验证') ||
        text.includes('向右滑动完成拼图') ||
        (text.includes('安全验证') && text.length < 600);

      const shopMatch = text.match(
        /([^\s\n｜|]{2,22}(?:专卖店|旗舰店|专营店|官方店|服饰店|男装店|女装店|企业店|小店))/
      );
      return {
        hasCompassNav,
        isLoginDom,
        isCaptchaDom,
        shopName: shopMatch ? shopMatch[1] : '',
      };
    })
    .catch(() => ({
      hasCompassNav: false,
      isLoginDom: false,
      isCaptchaDom: false,
      shopName: '',
    }));

  const isLoginUrl =
    !url ||
    url === 'about:blank' ||
    /\/login|passport|sso\.jinritemai\.com|fxg\.jinritemai\.com\/login/i.test(url) ||
    !url.includes('compass.jinritemai.com');

  const isCaptcha = /verify|captcha|secsdk/i.test(url) || evalInfo.isCaptchaDom;

  if (isCaptcha) {
    cachedStatus = {
      browserOpen: true,
      loggedIn: false,
      currentUrl: url,
      accountHint: '',
      lastCheckedAt: new Date().toISOString(),
      requiresManualAction: true,
      manualActionReason: '触发抖音平台安全验证，请点击「前置受控浏览器窗口」人工完成验证后继续。',
    };
    await createAlert(
      'captcha_guard',
      'error',
      '采集暂停：需要在受控浏览器手动完成安全验证',
      '罗盘页面触发了安全验证。系统已按安全规范自动暂停采集，请在受控浏览器窗口人工完成验证。'
    );
    return cachedStatus;
  }

  if (isLoginUrl || evalInfo.isLoginDom || !evalInfo.hasCompassNav) {
    cachedStatus = {
      browserOpen: true,
      loggedIn: false,
      currentUrl: url,
      accountHint: '',
      lastCheckedAt: new Date().toISOString(),
      requiresManualAction: true,
      manualActionReason: '尚未登录抖店罗盘，请扫码登录或在前置弹出的受控浏览器窗口中完成登录。',
    };
    return cachedStatus;
  }

  cachedStatus = {
    browserOpen: true,
    loggedIn: true,
    currentUrl: url,
    accountHint: evalInfo.shopName || '抖店账号在线',
    lastCheckedAt: new Date().toISOString(),
    requiresManualAction: false,
  };
  return cachedStatus;
}

async function openLoginWindow(bringToFront = true): Promise<CollectorStatus> {
  const page = await ensureBrowserPage();
  const curUrl = page.url();

  if (!curUrl.includes('compass.jinritemai.com')) {
    await page.goto(COMPASS_RANK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }

  const status = await inspectPageAuthAndGuard(page, true);

  if (bringToFront) {
    await page.bringToFront().catch(() => {});
    bringBrowserWindowToForegroundOnWindows();
  }

  return status;
}

async function focusBrowserWindow(): Promise<CollectorStatus> {
  const page = await ensureBrowserPage();
  if (!page.url().includes('compass.jinritemai.com')) {
    await page.goto(COMPASS_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
  }
  try {
    const cdp = await page.context().newCDPSession(page);
    const winInfo: any = await cdp.send('Browser.getWindowForTarget');
    if (winInfo?.windowId) {
      await cdp.send('Browser.setWindowBounds', {
        windowId: winInfo.windowId,
        bounds: { windowState: 'normal', left: 120, top: 70, width: 1360, height: 860 },
      });
    }
    await cdp.detach().catch(() => {});
  } catch {
    // Fallback to Win32 P/Invoke below
  }
  await page.bringToFront().catch(() => {});
  bringBrowserWindowToForegroundOnWindows();
  return inspectPageAuthAndGuard(page, true);
}

/**
 * 检查登录页二维码是否已过期；若已过期则自动点击页面上的「刷新」按钮获取新二维码
 */
async function tryRefreshExpiredQrOnPage(page: Page, forceClick = false): Promise<boolean> {
  const clicked = await page
    .evaluate((force) => {
      const bodyText = document.body?.innerText || '';
      const isExpired =
        force ||
        bodyText.includes('二维码已过期') ||
        bodyText.includes('二维码已失效') ||
        bodyText.includes('请刷新二维码');
      if (!isExpired) return false;

      // 查找二维码区域内的「刷新」按钮或文本节点并触发点击
      const candidates = Array.from(
        document.querySelectorAll('button, a, div, span')
      ) as HTMLElement[];
      for (const el of candidates) {
        const txt = (el.innerText || '').trim();
        if (txt === '刷新' || txt === '点击刷新' || txt === '刷新二维码') {
          const rect = el.getBoundingClientRect();
          if (rect.width > 16 && rect.width < 220 && rect.height > 14 && rect.height < 80) {
            el.click();
            return true;
          }
        }
      }
      return false;
    }, forceClick)
    .catch(() => false);

  // 同时遍历可能存在的登录 iframe（如 sso.jinritemai.com 嵌套登录框）
  if (!clicked) {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const fClicked = await frame
        .evaluate((force) => {
          const txt = document.body?.innerText || '';
          if (!force && !txt.includes('过期') && !txt.includes('失效')) return false;
          const els = Array.from(document.querySelectorAll('button, a, div, span')) as HTMLElement[];
          for (const el of els) {
            const t = (el.innerText || '').trim();
            if (t === '刷新' || t === '点击刷新') {
              el.click();
              return true;
            }
          }
          return false;
        }, forceClick)
        .catch(() => false);
      if (fClicked) {
        await sleep(1200);
        return true;
      }
    }
  }

  if (clicked) {
    await sleep(1200);
    return true;
  }
  return false;
}

/**
 * 截取受控浏览器当前的登录页/二维码画面，若检测到「二维码已过期」会自动点击刷新！
 */
async function captureLoginScreenshot(): Promise<{
  status: CollectorStatus;
  screenshotDataUrl: string;
}> {
  const page = await ensureBrowserPage();
  const curUrl = page.url();
  if (!curUrl || curUrl === 'about:blank') {
    await page.goto(COMPASS_RANK_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await waitForCompassSpaSettled(page, 8000);
  }

  const status = await inspectPageAuthAndGuard(page, false);

  if (!status.loggedIn) {
    // 确保停留在扫码登录模式，并自动刷新过期的二维码
    const qrTab = page.getByText('扫码登录', { exact: true }).first();
    if (await qrTab.isVisible().catch(() => false)) {
      await qrTab.click().catch(() => {});
      await sleep(300);
    }
    await tryRefreshExpiredQrOnPage(page, false);
  }

  const buf = await page.screenshot({
    type: 'jpeg',
    quality: 82,
    clip: { x: 0, y: 0, width: 1460, height: 820 },
  });

  return {
    status,
    screenshotDataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
  };
}

/**
 * 手动强制刷新二维码：优先点击页面「刷新」按钮，若未找到则直接重载登录页生成全新二维码
 */
async function refreshLoginQr(): Promise<{
  status: CollectorStatus;
  screenshotDataUrl: string;
}> {
  const page = await ensureBrowserPage();
  const status = await inspectPageAuthAndGuard(page, false);
  if (!status.loggedIn) {
    const refreshedInPlace = await tryRefreshExpiredQrOnPage(page, true);
    if (!refreshedInPlace) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      await sleep(1800);
    }
  }
  return captureLoginScreenshot();
}

/**
 * 支持用户在前端实时画面上直接鼠标点击对应位置（如点击刷新按钮、切换扫码/账密等）
 */
async function clickPage(
  xRatio: number,
  yRatio: number
): Promise<{
  status: CollectorStatus;
  screenshotDataUrl: string;
}> {
  const page = await ensureBrowserPage();
  const x = Math.max(0, Math.min(1459, Math.round(xRatio * 1460)));
  const y = Math.max(0, Math.min(819, Math.round(yRatio * 820)));
  await page.mouse.click(x, y);
  await sleep(1000);
  const status = await inspectPageAuthAndGuard(page, false);
  const buf = await page.screenshot({
    type: 'jpeg',
    quality: 82,
    clip: { x: 0, y: 0, width: 1460, height: 820 },
  });
  return {
    status,
    screenshotDataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
  };
}

/**
 * 智能提取 Cookie：支持直接粘贴「复制为 cURL (bash / cmd)」、整段 Request Headers 或纯 Cookie 字符串
 */
function extractCookiePairsFromAnyFormat(rawInput: string): Array<{ name: string; value: string }> {
  // 还原 Windows CMD cURL 中的 ^ 转义符
  const normalized = (rawInput || '')
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^"/g, '"')
    .replace(/\^'/g, "'")
    .replace(/\^%/g, '%')
    .replace(/\^&/g, '&')
    .trim();

  if (!normalized) return [];

  // 若用户误复制了 zijieapi.com / bytedapm.com 等第三方埋点请求且完全不含 cookie，给出精准引导
  if (
    /zijieapi\.com|snssdk\.com|bytedapm\.com/i.test(normalized) &&
    !/cookie/i.test(normalized) &&
    !/\s-b\s/i.test(normalized)
  ) {
    throw new Error(
      '您刚才复制的是字节跳动统计埋点请求（如 mcs.zijieapi.com），该请求不包含登录 Cookie！请在 Network 左侧过滤框输入 compass，右键点击 compass.jinritemai.com 的请求 → 选择「复制」→「复制为 cURL (bash)」后再粘贴。'
    );
  }

  let cookieBody = '';

  // 1. 匹配 cURL 中的 -b '...' 或 --cookie '...' 或 -b "..."
  const curlBMatch =
    normalized.match(/(?:^|\s)(?:-b|--cookie)\s+'([^']+)'/) ||
    normalized.match(/(?:^|\s)(?:-b|--cookie)\s+"([^"]+)"/);
  if (curlBMatch) {
    cookieBody = curlBMatch[1];
  }

  // 2. 匹配 cURL 中的 -H 'cookie: ...' 或 -H "cookie: ..."
  if (!cookieBody) {
    const curlHMatch =
      normalized.match(/-H\s+'cookie:\s*([^']+)'/i) ||
      normalized.match(/-H\s+"cookie:\s*([^"]+)"/i);
    if (curlHMatch) {
      cookieBody = curlHMatch[1];
    }
  }

  // 3. 匹配浏览器 DevTools Request Headers 表格复制出的多行格式（cookie 占一行，下一行是值；或 cookie: 值）
  if (!cookieBody) {
    const lines = normalized.split(/\r?\n/).map((l) => l.trim());
    for (let i = 0; i < lines.length; i++) {
      if (/^cookie$/i.test(lines[i]) && lines[i + 1]) {
        cookieBody = lines[i + 1];
        break;
      }
      const colonMatch = lines[i].match(/^cookie:\s*(.+)$/i);
      if (colonMatch) {
        cookieBody = colonMatch[1];
        break;
      }
    }
  }

  // 4. 若用户直接粘贴了纯 key=val; key2=val2 字符串（且不是整段无 Cookie 的 HTTP Headers）
  if (!cookieBody) {
    if (/sec-fetch-site|user-agent|accept-language/i.test(normalized)) {
      throw new Error(
        '粘贴的请求头中未找到 Cookie 字段！原因通常是点到了非罗盘主站请求。请在 Network 过滤框输入 compass，右键点击任意一条请求 → 选择「复制 (Copy)」→「复制为 cURL (bash)」粘贴即可。'
      );
    }
    cookieBody = normalized;
  }

  const pairs = cookieBody
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);

  const parsed: Array<{ name: string; value: string }> = [];
  const forbiddenNames = new Set([
    'path',
    'domain',
    'expires',
    'max-age',
    'secure',
    'httponly',
    'samesite',
  ]);

  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (!name || /\s/.test(name) || forbiddenNames.has(name.toLowerCase())) continue;
    parsed.push({ name, value });
  }

  return parsed;
}

async function importCookies(rawCookieString: string): Promise<CollectorStatus> {
  const parsedPairs = extractCookiePairsFromAnyFormat(rawCookieString);
  if (parsedPairs.length === 0) {
    throw new Error('未能识别出有效的 Cookie，请按下方图示使用「复制为 cURL (bash)」粘贴');
  }

  const page = await ensureBrowserPage();
  const cookiesToAdd: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
  }> = [];

  for (const { name, value } of parsedPairs) {
    cookiesToAdd.push(
      { name, value, domain: '.jinritemai.com', path: '/' },
      { name, value, domain: 'compass.jinritemai.com', path: '/' }
    );
  }

  await browserContext!.addCookies(cookiesToAdd);
  await page.goto(COMPASS_RANK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  return inspectPageAuthAndGuard(page, true);
}

async function logoutSession(): Promise<void> {
  if (browserContext) {
    await browserContext.clearCookies();
  }
  if (mainPage && !mainPage.isClosed()) {
    await mainPage.goto(COMPASS_LOGIN_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
  }
  cachedStatus = {
    browserOpen: Boolean(browserContext),
    loggedIn: false,
    currentUrl: COMPASS_LOGIN_URL,
    accountHint: '',
    lastCheckedAt: new Date().toISOString(),
    requiresManualAction: true,
    manualActionReason: '已退出抖店登录态',
  };
}

export async function checkCollectorStatus(probeActive = true): Promise<CollectorStatus> {
  if (currentTask !== null || pendingCount > 0) return statusWithQueue();
  if (!browserContext || !mainPage || mainPage.isClosed()) {
    cachedStatus = {
      browserOpen: false,
      loggedIn: false,
      currentUrl: '',
      accountHint: '',
      lastCheckedAt: new Date().toISOString(),
      requiresManualAction: false,
    };
    return statusWithQueue();
  }
  if (probeActive) {
    await enqueueCollectorTask('检查登录状态', async () => {
      if (mainPage && !mainPage.isClosed()) await inspectPageAuthAndGuard(mainPage, false);
    });
  }
  return statusWithQueue();
}

function statusWithQueue(): CollectorStatus {
  return { ...cachedStatus, queue: { busy: currentTask !== null, pendingCount, currentTask } };
}

async function closeCollector(): Promise<void> {
  const context = browserContext;
  browserContext = null;
  mainPage = null;
  cachedStatus = {
    browserOpen: false,
    loggedIn: false,
    currentUrl: '',
    accountHint: '',
    lastCheckedAt: new Date().toISOString(),
    requiresManualAction: false,
  };
  await context?.close().catch(() => {});
}

/**
 * 深度遍历罗盘官方接口 JSON 响应，提取商品列表数组（兼容罗盘不同子榜单接口格式）
 */
function extractRankObjectsFromJson(payload: any): any[] {
  if (!payload || typeof payload !== 'object') return [];
  const results: any[] = [];

  function isLikelyProductObject(obj: any): boolean {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const keys = Object.keys(obj);
    return (
      keys.some((k) =>
        /^(product_id|product_id_str|item_id|goods_id|promotion_id|product_info|goods_info|product_name)$/i.test(
          k
        )
      ) ||
      ('title' in obj && ('cover' in obj || 'price' in obj || 'shop_name' in obj))
    );
  }

  function walk(node: any, depth: number) {
    if (depth > 8 || !node) return;
    if (Array.isArray(node)) {
      if (node.length > 0 && isLikelyProductObject(node[0])) {
        results.push(...node);
        return;
      }
      for (const child of node) walk(child, depth + 1);
    } else if (typeof node === 'object') {
      for (const key of Object.keys(node)) {
        walk(node[key], depth + 1);
      }
    }
  }

  walk(payload, 0);
  return results;
}

function formatSingleRangeBoundary(unit: string, val: number): string {
  if (!Number.isFinite(val)) return '';
  if (unit === 'price') {
    const yuan = val / 100;
    if (yuan >= 10000) {
      const wan = Number((yuan / 10000).toFixed(2));
      return `¥${wan.toLocaleString('en-US')}万`;
    }
    return `¥${Math.round(yuan).toLocaleString('en-US')}`;
  }
  if (unit === 'ratio') {
    const pct = Number((val * 100).toFixed(2));
    return `${pct}%`;
  }
  // unit === 'number' or default count
  if (val >= 10000) {
    const wan = Number((val / 10000).toFixed(2));
    return `${wan.toLocaleString('en-US')}万`;
  }
  return Math.round(val).toLocaleString('en-US');
}

function formatAnyMetric(field: any): string {
  if (field === null || field === undefined) return '';
  if (typeof field === 'string') return field.trim();
  if (typeof field === 'number') return String(field);
  if (typeof field === 'object') {
    // 解析罗盘官方接口标准区间结构: { value_range: [{ unit: 'price'|'number'|'ratio', value: ... }, ...] }
    if (Array.isArray(field.value_range) && field.value_range.length > 0) {
      const parts = field.value_range
        .map((node: any) =>
          node && node.value !== undefined
            ? formatSingleRangeBoundary(String(node.unit || 'number'), Number(node.value))
            : ''
        )
        .filter(Boolean);
      if (parts.length === 2 && parts[0] === parts[1]) return parts[0];
      if (parts.length > 0) return parts.join('-');
    }
    if (field.single_value && field.single_value.value !== undefined) {
      return formatSingleRangeBoundary(
        String(field.single_value.unit || 'number'),
        Number(field.single_value.value)
      );
    }
    for (const k of [
      'value_str',
      'range_str',
      'format_value',
      'display_value',
      'show_value',
      'text',
      'str',
      'value',
    ]) {
      if (field[k] !== undefined && field[k] !== null && typeof field[k] !== 'object') {
        return String(field[k]).trim();
      }
    }
  }
  return '';
}

function pickMetricByKeyPattern(raw: any, preferredKeys: string[], regexFallback: RegExp): string {
  if (!raw || typeof raw !== 'object') return '';
  for (const k of preferredKeys) {
    if (raw[k] !== undefined) {
      const formatted = formatAnyMetric(raw[k]);
      if (formatted) return formatted;
    }
  }
  for (const k of Object.keys(raw)) {
    if (regexFallback.test(k)) {
      const formatted = formatAnyMetric(raw[k]);
      if (formatted) return formatted;
    }
  }
  return '';
}

function normalizeXhrProduct(raw: any, indexFallback: number): CompassRankItem | null {
  const info =
    raw.product_info || raw.goods_info || raw.item_info || raw.base_info || raw.product || raw;
  const shopFromList = Array.isArray(info.shop_list) && info.shop_list.length > 0 ? info.shop_list[0] : null;
  const shop = shopFromList || raw.shop_info || info.shop_info || raw;

  const productId = String(
    info.id ||
      info.product_id_str ||
      info.product_id ||
      info.item_id ||
      info.goods_id ||
      raw.product_id_str ||
      raw.product_id ||
      raw.item_id ||
      raw.id ||
      ''
  ).trim();

  const title = String(
    info.name ||
      info.product_name ||
      info.title ||
      info.goods_name ||
      raw.product_name ||
      raw.title ||
      ''
  ).trim();

  if (!productId && !title) return null;

  const finalHash = crypto
    .createHash('sha256')
    .update(`${indexFallback}|${title}|${JSON.stringify(raw).slice(0, 300)}`)
    .digest('hex')
    .slice(0, 16);
  const finalId = productId || `dy_${finalHash}`;

  const imageUrl = String(
    info.image_url ||
      info.cover ||
      info.cover_url ||
      info.img_url ||
      info.pic ||
      raw.cover ||
      ''
  ).trim();

  let priceVal =
    formatAnyMetric(info.price_bin) ||
    formatAnyMetric(info.price_band) ||
    formatAnyMetric(raw.price_bin) ||
    formatAnyMetric(raw.price_band) ||
    formatAnyMetric(info.price_str);

  if (!priceVal && info.price !== undefined) {
    if (typeof info.price === 'number') {
      priceVal = info.price > 1000 ? `¥${(info.price / 100).toFixed(0)}` : `¥${info.price}`;
    } else {
      priceVal = formatAnyMetric(info.price);
    }
  }

  const shopName = String(
    shop.shop_name ||
      shop.author_info?.author_nick_name ||
      raw.shop_name ||
      info.shop_name ||
      shop.name ||
      ''
  ).trim();

  return {
    rankPosition: Number(info.rank || raw.rank || raw.rank_num || raw.index || indexFallback),
    productId: finalId,
    title,
    imageUrl,
    productUrl:
      info.product_detail_h5_url ||
      info.detail_url ||
      info.product_url ||
      `https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=${finalId}`,
    shopName,
    priceText: priceVal,
    gmvRangeText: pickMetricByKeyPattern(
      raw,
      ['new_pay_amt', 'pay_amt', 'live_pay_amt', 'card_pay_amt', 'search_pay_amt', 'video_pay_amt'],
      /(pay_amt|gmv)$/i
    ),
    clickRangeText: pickMetricByKeyPattern(
      raw,
      ['product_click_cnt', 'click_cnt', 'card_click_cnt', 'search_click_cnt', 'show_cnt'],
      /(click_cnt|show_cnt|watch_cnt)$/i
    ),
    salesRangeText: pickMetricByKeyPattern(
      raw,
      ['pay_combo_cnt', 'pay_cnt', 'card_pay_combo_cnt', 'live_pay_combo_cnt', 'sales_cnt'],
      /(combo_cnt|pay_cnt|sales_cnt|sale_num)$/i
    ),
    conversionRateText: pickMetricByKeyPattern(
      raw,
      ['product_click_pay_cnt_ratio', 'pay_rate', 'click_pay_rate', 'conversion_rate'],
      /(ratio|rate)$/i
    ),
  };
}

/**
 * 使用纯字符串脚本执行浏览器端 DOM 提取，彻底避免 tsx/esbuild 注入 __name 辅助函数导致浏览器内报错
 */
async function extractDomTableRows(page: Page, pageOffset = 0): Promise<CompassRankItem[]> {
  const browserScript = `((offset) => {
    const ths = Array.from(document.querySelectorAll('table thead th')).map((th) =>
      (th.textContent || '').replace(/\\s+/g, '').trim()
    );
    const findIdx = (patterns, fb) => {
      for (const p of patterns) {
        const idx = ths.findIndex((t) => p.test(t));
        if (idx !== -1) return idx;
      }
      return fb;
    };
    const rankCol = findIdx([/^(排名|序号)/], 0);
    const prodCol = findIdx([/^商品$/], 1);
    const shopCol = findIdx([/店铺/], 2);
    const gmvCol = findIdx([/支付金额|成交金额|GMV/i], 3);
    const clickCol = findIdx([/点击次数|曝光次数|观看次数/], 4);
    const salesCol = findIdx([/成交件数|销售件数|销量/], 5);
    const convCol = findIdx([/转化率/], 6);

    const trList = Array.from(document.querySelectorAll('table tbody tr')).filter((tr) => {
      const cls = tr.className || '';
      if (cls.includes('measure-row') || tr.getAttribute('aria-hidden') === 'true') return false;
      const rect = tr.getBoundingClientRect();
      return rect.height > 10 && tr.querySelectorAll('td').length >= 4;
    });

    const out = [];
    trList.forEach((tr, idx) => {
      const tds = Array.from(tr.querySelectorAll('td'));
      const rankLine = ((tds[rankCol] && tds[rankCol].innerText) || '').trim().split('\\n')[0].trim();
      const rankPosition = /^\\d+$/.test(rankLine) ? Number(rankLine) : offset + idx + 1;

      const productCell = tds[prodCol] || tds[1];
      const imgEl = productCell ? productCell.querySelector('img') : null;
      let imageUrl = (imgEl && (imgEl.getAttribute('src') || imgEl.getAttribute('data-src'))) || '';
      if (imageUrl.startsWith('//')) imageUrl = 'https:' + imageUrl;

      const lines = ((productCell && productCell.innerText) || '').split('\\n').map((s) => s.trim()).filter(Boolean);
      const priceLine = lines.find((l) => l.includes('价格带') || l.includes('¥')) || '';
      const priceText = priceLine.replace('价格带', '').trim();
      const title = lines.find((l) => l !== priceLine && !/^¥\\d/.test(l) && l.length >= 3) || lines[0] || '';

      let productId = '';
      try {
        const fKey = Object.keys(tr).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        let cur = fKey ? tr[fKey] : null;
        for (let d = 0; d < 14 && cur; d++, cur = cur.return) {
          const rec = cur.memoizedProps && (cur.memoizedProps.record || cur.memoizedProps.rowData || cur.memoizedProps.item);
          if (rec && typeof rec === 'object') {
            const info = rec.product_info || rec;
            if (info.id) { productId = String(info.id); break; }
            if (info.product_id) { productId = String(info.product_id); break; }
          }
        }
      } catch (e) {}

      const shopName = ((tds[shopCol] && tds[shopCol].innerText) || '').split('\\n').map((s) => s.trim()).find((s) => s.length > 1) || '';
      const cellRange = (c) => (c >= 0 && c < tds.length && tds[c] ? (tds[c].innerText || '').replace(/\\s+/g, '').trim() : '');

      if (title && !title.includes('暂无数据')) {
        out.push({
          rankPosition,
          productId,
          title,
          imageUrl,
          productUrl: productId ? 'https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=' + productId : 'https://compass.jinritemai.com/shop/chance/rank-product',
          shopName,
          priceText,
          gmvRangeText: cellRange(gmvCol),
          clickRangeText: cellRange(clickCol),
          salesRangeText: cellRange(salesCol),
          conversionRateText: cellRange(convCol)
        });
      }
    });
    return out;
  })(${Number(pageOffset) || 0})`;

  return page.evaluate(browserScript) as Promise<CompassRankItem[]>;
}

/**
 * 等待罗盘页面加载动画结束
 */
async function waitForTableLoadingDone(page: Page, maxMs = 6000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const spinning = await page
      .locator('.auxo-spin-spinning, .ant-spin-spinning, [class*="spin-spinning"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!spinning) break;
    await sleep(350);
  }
}

/**
 * 演示模拟数据（保留用于未扫码时体验系统去重与待审全流程）
 */
async function generateDemoCompassResults(params: CompassSearchParams): Promise<CompassRankItem[]> {
  const brand = (params.brandKeyword || 'JEEPSPIRIT').trim();
  const brandUpper = brand.toUpperCase();
  const max = Math.min(params.maxItems || 20, 50);

  const templates = [
    {
      id: '3709812001928374001',
      suffix: '冬季男款美式复古加绒保暖直筒休闲长裤工装裤',
      shop: `${brandUpper}光象界限专卖店`,
      price: '¥179',
      gmv: '¥100万-¥250万',
      clicks: '5万-7.5万',
      sales: '7,500-1万',
      conv: '10%-15%',
      origin: '福建泉州',
      exactSales: null,
      color: '#1e293b',
      styleLabel: 'STYLE-PANTS-01',
    },
    {
      id: '3709812001928374002',
      suffix: '冬季新款重磅华夫格打底保暖加绒长袖T恤男',
      shop: `${brandUpper}浩瀚品质专卖店`,
      price: '¥179',
      gmv: '¥75万-¥100万',
      clicks: '7.5万-10万',
      sales: '5,000-7,500',
      conv: '10%-15%',
      origin: '福建石狮',
      exactSales: 6200,
      color: '#3f2e21',
      styleLabel: 'STYLE-WAFFLE-02',
    },
    {
      id: '3709812001928374003',
      suffix: '冬季新款高端双面针织半高领保暖打底衫男装(跨店同款)',
      shop: `${brandUpper}浩瀚领航专卖店`,
      price: '¥176',
      gmv: '¥75万-¥100万',
      clicks: '5万-7.5万',
      sales: '5,000-7,500',
      conv: '10%-15%',
      origin: '福建泉州',
      exactSales: null,
      color: '#3f2e21',
      styleLabel: 'STYLE-WAFFLE-02',
    },
    {
      id: '3709812001928374004',
      suffix: '男士秋冬季加绒弯刀卫裤2026新款美式阔腿运动裤',
      shop: `${brandUpper}星辰男装专卖店`,
      price: '¥199',
      gmv: '¥75万-¥100万',
      clicks: '2.5万-5万',
      sales: '5,000-7,500',
      conv: '10%-15%',
      origin: '广东广州',
      exactSales: null,
      color: '#0f172a',
      styleLabel: 'STYLE-SWEATPANTS-04',
    },
    {
      id: '3709812001928374005',
      suffix: '吉普夹克秋冬加绒保暖翻领工装外套美式复古情侣上衣',
      shop: `${brandUpper}极志专卖店`,
      price: '¥109',
      gmv: '¥75万-¥100万',
      clicks: '10万-25万',
      sales: '5,000-7,500',
      conv: '5%-7.5%',
      origin: '泉州',
      exactSales: 500,
      color: '#7f1d1d',
      styleLabel: 'STYLE-JACKET-RED-05',
    },
    {
      id: '3709812001928374006',
      suffix: '秋冬季美式复古翻领工装夹克男加绒保暖外套(跨店同款)',
      shop: `${brandUpper}1941ESTD专卖店`,
      price: '¥115',
      gmv: '¥50万-¥75万',
      clicks: '7.5万-10万',
      sales: '2,500-5,000',
      conv: '7.5%-10%',
      origin: '福建晋江',
      exactSales: null,
      color: '#7f1d1d',
      styleLabel: 'STYLE-JACKET-RED-05',
    },
    {
      id: '3709812001928374007',
      suffix: '吉普秋冬加绒卫衣2026新款圆领刺绣宽松套头上衣',
      shop: `${brandUpper}迈奇专卖店`,
      price: '¥119-¥129',
      gmv: '¥50万-¥75万',
      clicks: '10万-25万',
      sales: '7,500-1万',
      conv: '7.5%-10%',
      origin: '浙江杭州',
      exactSales: null,
      color: '#991b1b',
      styleLabel: 'STYLE-HOODIE-07',
    },
    {
      id: '3709812001928374008',
      suffix: '冬季新款高端重磅羊羔绒立领摇粒绒保暖外套男',
      shop: `${brandUpper}浩瀚品质专卖店`,
      price: '¥176',
      gmv: '¥50万-¥75万',
      clicks: '2.5万-5万',
      sales: '2,500-5,000',
      conv: '10%-15%',
      origin: '江苏常熟',
      exactSales: 3180,
      color: '#475569',
      styleLabel: 'STYLE-FLEECE-08',
    },
    {
      id: '3709812001928374009',
      suffix: '冬季新款美式连帽三合一冲锋衣防风防水户外夹克',
      shop: `${brandUpper}策越专卖店`,
      price: '¥229',
      gmv: '¥50万-¥75万',
      clicks: '10万-25万',
      sales: '5,000-7,500',
      conv: '2.5%-5%',
      origin: '福建厦门',
      exactSales: null,
      color: '#cbd5e1',
      styleLabel: 'STYLE-SHELL-09',
    },
    {
      id: '3709812001928374010',
      suffix: '吉普冬季保暖白鸭绒轻薄羽绒服男女同款立领外套',
      shop: `${brandUpper}曜石专卖店`,
      price: '¥249',
      gmv: '¥50万-¥75万',
      clicks: '10万-25万',
      sales: '5,000-7,500',
      conv: '5%-7.5%',
      origin: '浙江嘉兴',
      exactSales: null,
      color: '#172554',
      styleLabel: 'STYLE-DOWN-10',
    },
  ];

  const items: CompassRankItem[] = [];
  for (let i = 0; i < Math.min(max, templates.length); i++) {
    const t = templates[i];
    const buf = await generatePlaceholderImageBuffer(t.styleLabel, t.color);
    const dataUri = `data:image/jpeg;base64,${buf.toString('base64')}`;
    items.push({
      rankPosition: i + 1,
      productId: t.id,
      title: `${brandUpper}${t.suffix}`,
      imageUrl: dataUri,
      productUrl: `https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=${t.id}`,
      shopName: t.shop,
      priceText: t.price,
      gmvRangeText: t.gmv,
      clickRangeText: t.clicks,
      salesRangeText: t.sales,
      conversionRateText: t.conv,
      originCity: t.origin,
      sales7dExact: t.exactSales,
      demoColorHex: t.color,
    });
  }
  return items;
}

/**
 * 执行罗盘商品榜单检索（真实已登录浏览器环境拦截 + DOM 双重融合）
 */
async function searchRankProducts(
  params: CompassSearchParams
): Promise<{ items: CompassRankItem[]; sourceMode: 'live' | 'demo' }> {
  if (params.mode === 'demo') {
    const demoItems = await generateDemoCompassResults(params);
    return { items: demoItems, sourceMode: 'demo' };
  }

  const page = await ensureBrowserPage();
  const interceptedItems: CompassRankItem[] = [];

  // 先挂载响应监听器，再打开/操作页面，避免漏掉首次进入榜单页返回的 JSON
  const onResponse = async (resp: any) => {
    try {
      const rUrl = resp.url();
      if (!rUrl.includes('jinritemai.com')) return;
      const cType = resp.headers()['content-type'] || '';
      if (!cType.includes('json')) return;

      const json = await resp.json();
      const rawList = extractRankObjectsFromJson(json);
      if (rawList.length > 0) {
        rawList.forEach((raw, idx) => {
          const norm = normalizeXhrProduct(raw, idx + 1);
          if (norm) interceptedItems.push(norm);
        });
      }
    } catch {
      // Ignore aborted or non-JSON responses
    }
  };

  page.on('response', onResponse);

  try {
    if (!page.url().includes('/shop/chance/rank-product')) {
      await page.goto(COMPASS_RANK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    // 严格等待 SPA 鉴权结束，若跳转到 /login 则立即返回明确未登录错误，方便前端自动弹出扫码框
    const auth = await inspectPageAuthAndGuard(page, true);
    if (!auth.loggedIn) {
      await createAlert(
        'login_expired',
        'warning',
        '抖店罗盘尚未登录，请先完成扫码或Cookie授权',
        auth.manualActionReason || '执行罗盘商品榜单搜索时检测到尚未登录抖店罗盘。'
      );
      const err: any = new Error(
        auth.manualActionReason || '尚未登录抖店罗盘，请先扫码登录抖店账号后再搜索榜单。'
      );
      err.code = 'NOT_LOGGED_IN';
      throw err;
    }

    // 每次搜索前先滚回页面最顶部，防止上一轮翻页后顶部榜单Tab和搜索框滚出可视区
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await sleep(300);

    // 等待页面搜索框渲染就绪
    await page
      .locator('input[placeholder*="搜索"]')
      .first()
      .waitFor({ state: 'visible', timeout: 10000 })
      .catch(() => {});
    await waitForTableLoadingDone(page, 5000);

    // 1. 切换榜单类型 Tab（如：总榜、搜索榜、直播榜、商品卡榜、同行低价榜）
    if (params.rankType) {
      const tabLoc = page.getByText(params.rankType, { exact: true }).first();
      if (await tabLoc.isVisible().catch(() => false)) {
        await tabLoc.scrollIntoViewIfNeeded().catch(() => {});
        await tabLoc.click().catch(() => {});
        await sleep(900);
        await waitForTableLoadingDone(page, 6000);
      }
    }

    // 2. 切换时间范围（实时 / 近1天 / 近7天 / 近30天）
    if (params.timeRange) {
      const timeLoc = page.getByText(params.timeRange, { exact: true }).first();
      if (await timeLoc.isVisible().catch(() => false)) {
        await timeLoc.scrollIntoViewIfNeeded().catch(() => {});
        await timeLoc.click().catch(() => {});
        await sleep(800);
        await waitForTableLoadingDone(page, 6000);
      }
    }

    // 3. 行业类目选择（精准读取行业类目选择器自身文本，支持切换为「全部」或任意子级类目）
    if (params.categoryPath && params.categoryPath.trim()) {
      const targetCat = params.categoryPath.trim();
      const parts = targetCat
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);

      const catContainer = page.locator('text=行业类目').locator('..').first();
      const currentCatBoxText = (await catContainer.innerText().catch(() => ''))
        .replace(/\s+/g, '');
      const normalizedTarget = parts.join('/');

      const isAllTarget = targetCat === '全部' || targetCat === '全部/全部';
      const alreadyMatched = isAllTarget
        ? currentCatBoxText.includes('全部') && !currentCatBoxText.includes('/')
        : parts.length > 0 && currentCatBoxText.includes(parts[parts.length - 1]);

      if (!alreadyMatched) {
        const catTrigger = catContainer
          .locator('input, [class*="select"], [class*="cascader"]')
          .first();
        if (await catTrigger.isVisible().catch(() => false)) {
          // 若目标是「全部」，优先尝试点击级联框右侧的清除(x)图标
          if (isAllTarget) {
            await catTrigger.hover().catch(() => {});
            await sleep(250);
            const clearBtn = catContainer.locator('[class*="clear"]').first();
            if (await clearBtn.isVisible().catch(() => false)) {
              await clearBtn.click().catch(() => {});
              await sleep(700);
              await waitForTableLoadingDone(page, 5000);
            } else {
              await catTrigger.click().catch(() => {});
              await sleep(450);
              const allOpt = page
                .locator('[class*="cascader"] li, [role="menuitem"], [class*="option"]')
                .filter({ hasText: /^全部/ })
                .first();
              if (await allOpt.isVisible().catch(() => false)) {
                await allOpt.click().catch(() => {});
                await sleep(600);
              }
              await page.keyboard.press('Escape').catch(() => {});
            }
          } else {
            await catTrigger.click().catch(() => {});
            await sleep(500);
            for (const seg of parts) {
              const opt = page
                .locator('[class*="cascader"] li, [role="menuitemcheckbox"], [role="menuitem"], [class*="option"]')
                .filter({ hasText: seg })
                .first();
              if (await opt.isVisible().catch(() => false)) {
                await opt.click().catch(() => {});
                await sleep(450);
              }
            }
            await page.keyboard.press('Escape').catch(() => {});
            await sleep(700);
            await waitForTableLoadingDone(page, 5000);
          }
        }
      }
      void normalizedTarget;
    }

    // 4. 品牌类型与价格带筛选
    if (params.brandType && params.brandType !== '不限') {
      const bt = page.getByText(params.brandType, { exact: true }).first();
      if (await bt.isVisible().catch(() => false)) {
        await bt.click().catch(() => {});
        await sleep(500);
      }
    }
    if (params.priceBand && params.priceBand !== '不限') {
      const pb = page.getByText(params.priceBand, { exact: true }).first();
      if (await pb.isVisible().catch(() => false)) {
        await pb.click().catch(() => {});
        await sleep(500);
      }
    }

    // 5. 在搜索框输入品牌关键词并回车触发罗盘检索
    const searchInput = page
      .locator('input[placeholder*="搜索所选条件下"], input[placeholder*="商品名"], input[placeholder*="搜索"]')
      .first();

    if (await searchInput.isVisible().catch(() => false)) {
      // 清空之前的阵列缓存，只收集本次搜索条件对应的最新榜单数据
      interceptedItems.length = 0;

      await searchInput.click();
      // 全选删除旧搜索词并输入新品牌词
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      if (params.brandKeyword && params.brandKeyword.trim()) {
        await searchInput.fill(params.brandKeyword.trim());
      }

      const waitRankApi = page
        .waitForResponse(
          (r) =>
            r.url().includes('jinritemai.com') &&
            (r.headers()['content-type'] || '').includes('json'),
          { timeout: 6000 }
        )
        .catch(() => null);

      await searchInput.press('Enter');
      await waitRankApi;
      await sleep(1200);
      await waitForTableLoadingDone(page, 6000);
    }

    const postAuth = await inspectPageAuthAndGuard(page, false);
    if (postAuth.requiresManualAction) {
      throw new Error(postAuth.manualActionReason || '需要人工处理安全验证或重新登录');
    }

    const maxItems = Math.min(params.maxItems || 20, 200);
    const mergedList: CompassRankItem[] = [];
    const seenKeys = new Set<string>();

    // 确保分页器回到第 1 页再开始采集；若已在第 1 页但刚才由于搜索词未变而没有触发新 XHR，则点一次当前时间按钮触发刷新请求
    const page1Btn = page
      .locator(
        '.auxo-pagination-item-1:not(.auxo-pagination-item-active), .ant-pagination-item-1:not(.ant-pagination-item-active), li[title="1"]:not([class*="active"])'
      )
      .first();
    if (await page1Btn.isVisible().catch(() => false)) {
      interceptedItems.length = 0;
      const waitPage1 = page
        .waitForResponse(
          (r) => r.url().includes('/compass_api/') && (r.headers()['content-type'] || '').includes('json'),
          { timeout: 6000 }
        )
        .catch(() => null);
      await page1Btn.click().catch(() => {});
      await waitPage1;
      await sleep(800);
      await waitForTableLoadingDone(page, 5000);
    } else if (interceptedItems.length === 0 && params.timeRange) {
      const timeLoc = page.getByText(params.timeRange, { exact: true }).first();
      if (await timeLoc.isVisible().catch(() => false)) {
        const waitRefresh = page
          .waitForResponse(
            (r) => r.url().includes('/compass_api/') && (r.headers()['content-type'] || '').includes('json'),
            { timeout: 5000 }
          )
          .catch(() => null);
        await timeLoc.click().catch(() => {});
        await waitRefresh;
        await sleep(600);
      }
    }

    const collectPageItems = async (pageIdx: number) => {
      const domRows = await extractDomTableRows(page, pageIdx * 10).catch(() => []);
      const xhrBatch = [...interceptedItems];

      // 优先直接使用罗盘官方接口当前页返回的精确数组（含独立 19 位 ID、完整标题、高清图、完整区间），绝不做标题前缀模糊匹配！
      if (xhrBatch.length > 0) {
        const pageSlice = xhrBatch.slice(-Math.max(10, domRows.length || 10));
        for (let i = 0; i < pageSlice.length; i++) {
          const xItem = pageSlice[i];
          const domByRank = domRows.find((d) => d.rankPosition === xItem.rankPosition) || domRows[i];
          const item: CompassRankItem = {
            rankPosition: xItem.rankPosition,
            productId: xItem.productId,
            title: xItem.title || domByRank?.title || '',
            imageUrl: xItem.imageUrl || domByRank?.imageUrl || '',
            productUrl: xItem.productUrl,
            shopName: xItem.shopName || domByRank?.shopName || '',
            priceText: xItem.priceText || domByRank?.priceText || '',
            gmvRangeText: xItem.gmvRangeText || domByRank?.gmvRangeText || '',
            clickRangeText: xItem.clickRangeText || domByRank?.clickRangeText || '',
            salesRangeText: xItem.salesRangeText || domByRank?.salesRangeText || '',
            conversionRateText: xItem.conversionRateText || domByRank?.conversionRateText || '',
          };
          const uniqueRowKey = `rank_${item.rankPosition}_${item.productId}`;
          if (!seenKeys.has(uniqueRowKey)) {
            seenKeys.add(uniqueRowKey);
            mergedList.push(item);
          }
        }
      } else if (domRows.length > 0) {
        for (const dRow of domRows) {
          const fallbackHash = crypto
            .createHash('sha256')
            .update(`${dRow.rankPosition}|${dRow.shopName}|${dRow.title}|${dRow.priceText}`)
            .digest('hex')
            .slice(0, 16);
          const finalProductId = dRow.productId || `dy_${fallbackHash}`;
          const isRealNumericId = /^\d{15,22}$/.test(finalProductId);
          const item: CompassRankItem = {
            ...dRow,
            productId: finalProductId,
            productUrl: isRealNumericId
              ? `https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=${finalProductId}`
              : dRow.productUrl,
          };
          const uniqueRowKey = `rank_${item.rankPosition}_${finalProductId}`;
          if (!seenKeys.has(uniqueRowKey)) {
            seenKeys.add(uniqueRowKey);
            mergedList.push(item);
          }
        }
      }
    };

    await collectPageItems(0);

    // 翻页采集（当 maxItems > 10 且页面有下一页时）
    const totalPagesNeeded = Math.ceil(maxItems / 10);
    for (let p = 2; p <= totalPagesNeeded; p++) {
      if (mergedList.length >= maxItems) break;
      const nextBtn = page
        .locator(
          'li[title="下一页"]:not([aria-disabled="true"]), .auxo-pagination-next:not(.auxo-pagination-disabled), .ant-pagination-next:not(.ant-pagination-disabled)'
        )
        .first();
      if (!(await nextBtn.isVisible().catch(() => false))) break;
      interceptedItems.length = 0;
      const waitNextPage = page
        .waitForResponse(
          (r) => r.url().includes('/compass_api/') && (r.headers()['content-type'] || '').includes('json'),
          { timeout: 6000 }
        )
        .catch(() => null);
      await nextBtn.click().catch(() => {});
      await waitNextPage;
      await sleep(900 + Math.floor(Math.random() * 500));
      await waitForTableLoadingDone(page, 5000);
      await collectPageItems(p - 1);
    }

    // 保存最近一次搜索调试摘要，便于排查页面结构变动
    await fs
      .writeFile(
        path.join(config.paths.rootDataDir, 'last-search-debug.json'),
        JSON.stringify(
          {
            at: new Date().toISOString(),
            url: page.url(),
            params,
            totalCollected: mergedList.length,
          },
          null,
          2
        )
      )
      .catch(() => {});

    return {
      items: mergedList.slice(0, maxItems),
      sourceMode: 'live',
    };
  } finally {
    page.off('response', onResponse);
  }
}

async function enrichProductDetail(
  item: CompassRankItem,
  sourceMode: 'live' | 'demo'
): Promise<{ originCity: string; sales7dExact: number | null }> {
  if (sourceMode === 'demo' || item.originCity !== undefined) {
    return {
      originCity: item.originCity || '',
      sales7dExact: item.sales7dExact ?? null,
    };
  }

  if (!browserContext || !item.productUrl.startsWith('http')) {
    return { originCity: '', sales7dExact: null };
  }

  let detailPage: Page | null = null;
  let capturedOrigin = '';
  let capturedExactSales: number | null = null;

  try {
    await sleep(900 + Math.floor(Math.random() * 800));
    detailPage = await browserContext.newPage();

    detailPage.on('response', async (resp) => {
      try {
        const cType = resp.headers()['content-type'] || '';
        if (!cType.includes('json')) return;
        const text = await resp.text();
        const originMatch =
          text.match(
            /"(?:send_addr|freight_addr|origin_place|departure_city|location|delivery_from)"\s*:\s*"([^"]{2,20})"/
          ) || text.match(/从([\u4e00-\u9fa5]{2,10})发货/);
        if (originMatch && !capturedOrigin) {
          capturedOrigin = originMatch[1];
        }
        const salesMatch = text.match(/"(?:sell_num|sales_7d|seven_day_sales)"\s*:\s*(\d+)/);
        if (salesMatch && capturedExactSales === null) {
          const val = Number(salesMatch[1]);
          if (Number.isFinite(val) && val >= 0) capturedExactSales = val;
        }
      } catch {
        // Ignore
      }
    });

    await detailPage
      .goto(item.productUrl, { waitUntil: 'domcontentloaded', timeout: 12000 })
      .catch(() => {});
    await sleep(1200);

    const bodyText = await detailPage
      .locator('body')
      .innerText({ timeout: 2500 })
      .catch(() => '');

    if (/请完成下列验证|向右滑动|安全验证/.test(bodyText)) {
      return { originCity: capturedOrigin, sales7dExact: capturedExactSales };
    }

    if (!capturedOrigin) {
      const domOrigin =
        bodyText.match(/发货[地\s:：]+([\u4e00-\u9fa5]{2,12})/) ||
        bodyText.match(/([\u4e00-\u9fa5]{2,6}(?:省|市))[\u4e00-\u9fa5]{0,6}\s*[|｜]\s*快递/);
      if (domOrigin) {
        capturedOrigin = domOrigin[1].trim();
      }
    }

    if (capturedExactSales === null) {
      const exactMatch = bodyText.match(/近7天已售\s*(\d+)\s*件/);
      if (exactMatch) {
        capturedExactSales = Number(exactMatch[1]);
      }
    }
  } catch {
    // Fallback empty
  } finally {
    if (detailPage && !detailPage.isClosed()) {
      await detailPage.close().catch(() => {});
    }
  }

  return {
    originCity: capturedOrigin,
    sales7dExact: capturedExactSales,
  };
}

export const openCompassLoginWindow = serializeCollectorTask('打开抖店登录窗口', openLoginWindow);
export const focusControlledBrowserWindow = serializeCollectorTask('前置浏览器窗口', focusBrowserWindow);
export const captureLoginPageScreenshot = serializeCollectorTask('读取登录二维码', captureLoginScreenshot);
export const forceRefreshLoginQr = serializeCollectorTask('刷新登录二维码', refreshLoginQr);
export const clickOnControlledPage = serializeCollectorTask('操作登录页面', clickPage);
export const importCompassCookies = serializeCollectorTask('导入抖店登录态', importCookies);
export const logoutCompassSession = serializeCollectorTask('退出抖店登录', logoutSession);
export const searchCompassRankProducts = serializeCollectorTask('检索商品榜单', searchRankProducts);
export const enrichProductDetailFromStorePage = serializeCollectorTask('采集商品详情', enrichProductDetail);
export const closeCompassCollector = serializeCollectorTask('关闭浏览器', closeCollector);
