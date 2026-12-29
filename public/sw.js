/**
 * 拾念 SHINIAN · 移动端 PWA 轻量 Service Worker（SYNC-ENGINE-001）
 *
 * 隐私安全铁律：
 *  1. 绝不拦截或缓存任何 `/api/*`、`/mcp` 或非 GET 请求，避免敏感私人笔记残留在浏览器 Cache Storage；
 *  2. 仅缓存极简图标与离线兜底提示，赋予 iPhone / Android / 桌面浏览器原生「添加到主屏幕」PWA 体验。
 */
const SHELL_CACHE = 'shinian-pwa-shell-v1';
const STATIC_ASSETS = ['/manifest.webmanifest', '/icon.png', '/apple-touch-icon.png', '/favicon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 严禁缓存任何 API / MCP 响应
  if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
              + '<title>拾念 SHINIAN · 当前离线</title>'
              + '<body style="font-family:system-ui,sans-serif;background:#19191b;color:#f3f4f6;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;margin:0">'
              + '<div style="max-width:420px;text-align:center"><h2>拾念暂时无法连接服务器</h2>'
              + '<p style="color:#9ca3af;line-height:1.6">请检查网络连接或确认你的拾念云端服务器正在运行，恢复网络后刷新页面即可自动继续同步。</p>'
              + '<button onclick="location.reload()" style="margin-top:12px;padding:10px 18px;border-radius:10px;border:0;background:#3b82f6;color:#fff;font-size:14px;cursor:pointer">重新连接</button>'
              + '</div></body></html>',
            { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
          ),
      ),
    );
    return;
  }

  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req)),
    );
  }
});
