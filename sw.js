/* 教师助手 · 手机端 Service Worker
 *
 * 目标：离线也能打开页面、看到上次缓存的课表。
 *
 * 缓存策略分三类（关键：不能一律缓存，否则永远看到旧课表）：
 *
 *  1. 页面骨架（index.html / phone-app.js / logic.js / supabase.js / 图标）
 *     → Cache First。这些只在重新部署时变，缓存起来让离线也能秒开。
 *
 *  2. Supabase 数据（REST 表 + Storage 快照）
 *     → Network First，失败回退缓存。优先拿最新，断网时用上次的。
 *       注意 schedule_rev.json 必须走网络，不能缓存——它是版本号探针，
 *       缓存了手机就永远发现不了新数据。
 *
 *  3. 其它请求（/api/health 等局域网探测）
 *     → 直接放行，不缓存。局域网探测必须实时，缓存会导致误判。
 */

const VERSION = 'v1';
const SHELL_CACHE = `ts-shell-${VERSION}`;
const DATA_CACHE = `ts-data-${VERSION}`;

// 页面骨架：首次安装时预缓存，保证离线能开
const SHELL_FILES = [
  './',
  './index.html',
  './phone-app.js',
  './logic.js',
  './supabase.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

/* ---------- 安装：预缓存骨架 ---------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => {
        // 逐个添加，某个文件失败不影响其它（避免一个 404 让整个 SW 装不上）
        return Promise.all(
          SHELL_FILES.map((url) =>
            cache.add(url).catch(() => {
              /* 忽略单个失败，离线时少一个文件总比 SW 装不上好 */
            })
          )
        );
      })
      .then(() => self.skipWaiting()) // 新 SW 立即接管，不等旧页面关闭
  );
});

/* ---------- 激活：清掉旧版本缓存 ---------- */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== DATA_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim()) // 立即接管所有页面
  );
});

/* ---------- 请求拦截 ---------- */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 只处理 GET；POST/PUT 等写操作直接放行（页面是只读的，但仍要保险）
  if (req.method !== 'GET') return;

  // 局域网探测（/api/health）与任何 /api/ 请求：不缓存，直接走网络
  // 这些必须实时，缓存会导致「明明连上电脑却显示云端」之类的误判
  if (url.pathname.startsWith('/api/')) return;

  // schedule_rev.json 是版本号探针：必须实时，缓存了就永远发现不了更新
  if (url.pathname.endsWith('/schedule_rev.json')) return;

  // Supabase 数据（REST 表 + Storage 快照）：Network First
  if (url.hostname.endsWith('.supabase.co')) {
    event.respondWith(networkFirst(req, DATA_CACHE));
    return;
  }

  // 本站骨架：Cache First
  if (url.origin === self.location.origin) {
    event.respondWith(cacheFirst(req, SHELL_CACHE));
    return;
  }

  // 其它外部资源：正常网络，不干预
});

/* ---------- 策略实现 ---------- */

// 缓存优先：命中缓存直接返回，未命中才走网络并写入缓存
async function cacheFirst(req, cacheName) {
  const cached = await caches.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      const cache = await caches.open(cacheName);
      cache.put(req, res.clone());
    }
    return res;
  } catch (e) {
    // 离线且没缓存：给一个可读的兜底页（仅导航请求）
    if (req.mode === 'navigate') return offlineFallback();
    throw e;
  }
}

// 网络优先：先试网络（拿最新数据），失败回退缓存（离线可看）
async function networkFirst(req, cacheName) {
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      const cache = await caches.open(cacheName);
      cache.put(req, res.clone());
    }
    return res;
  } catch (e) {
    const cached = await caches.match(req);
    if (cached) return cached;
    throw e;
  }
}

// 离线兜底页：告诉用户现在是离线，并给个重试按钮
function offlineFallback() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>离线</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;
       text-align:center;padding:24px}
  .box{max-width:340px}
  h1{font-size:20px;margin:0 0 12px}
  p{color:#94a3b8;font-size:14px;line-height:1.7;margin:0 0 20px}
  button{background:#38bdf8;color:#0f172a;border:0;border-radius:999px;
         padding:11px 26px;font-size:15px;font-weight:600;cursor:pointer}
</style></head>
<body><div class="box">
  <h1>当前离线</h1>
  <p>手机没有网络，也没有缓存到这一页。<br>
     连上网络后重试；或连上电脑所在的 WiFi，<br>
     用局域网地址直接访问。</p>
  <button onclick="location.reload()">重试</button>
</div></body></html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
