/* 宿舍出勤统计 · Service Worker
 *
 * 缓存策略：
 *   - 仅接管本目录的外壳清单，打开页面时先联网，失败则回落本版安装时校验过的页面
 *   - 其余清单资源优先本版缓存，接口和目录外资源不拦截
 *
 * 发新版本时把 CACHE 的版本号 +1，旧缓存会在 activate 阶段自动清理。
 */
var CACHE = 'dorm-attendance-v16';
var PAGE_VERSION = 'v2.13（2026-12-30）';

var ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.keys().then(function (before) {
      // addAll 会在页面版号校验前替换条目；有在用控制器时，不能复用已有缓存名。
      if (self.registration.active && before.indexOf(CACHE) >= 0) {
        throw new Error('缓存名已占用，请递增版本后再发布');
      }
      return installShell()['catch'](function (err) {
        // 清除本次新建但未通过校验的缓存，不碰已存在的同名缓存和上一版。
        if (before.indexOf(CACHE) >= 0) throw err;
        return caches.delete(CACHE).then(function () { throw err; });
      });
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

function installShell() {
  return caches.open(CACHE).then(function (cache) {
    // 页面与控制器可能先后到达。资源不齐或版本不匹配时不接管，仍由旧壳负责离线打开。
    return cache.addAll(ASSETS.map(function (u) {
      return new Request(u, { cache: 'reload' });
    })).then(function () {
      return Promise.all(['./', './index.html'].map(function (u) {
        return cache.match(u).then(function (res) { return res.text(); }).then(function (html) {
          if (html.indexOf("var APP_VER = '" + PAGE_VERSION + "';") < 0) {
            throw new Error('页面与离线版本不一致');
          }
        });
      }));
    });
  });
}

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return /^dorm-attendance-v\d+$/.test(k) && k !== CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  // 同一域名可以有多个独立应用。只取本目录清单内的静态资源，不缓存接口。
  var scope = self.registration.scope;
  if (url.origin !== self.location.origin || url.href.indexOf(scope) !== 0) return;
  var rel = './' + url.pathname.slice(new URL(scope).pathname.length);
  if (ASSETS.indexOf(rel) < 0) return;

  if (req.mode === 'navigate') {
    // 离线页只在安装时写入，失败页或其他版本的在线响应不覆盖已验证的本地副本。
    function fallback() {
      return caches.open(CACHE).then(function (c) { return c.match('./index.html'); });
    }
    e.respondWith(
      fetch(req).then(function (res) {
        return res.ok ? res : fallback();
      }, fallback)
    );
    return;
  }

  e.respondWith(
    caches.open(CACHE).then(function (c) { return c.match(rel); })
      .then(function (cached) { return cached || fetch(req); })
  );
});
