const APP_VERSION = '1.4.91';
const CACHE_NAME = `clear-maker-2b-v${APP_VERSION}`;
// バージョンをまたいで残すキャッシュ（ライブラリ・フォントと、問題画像）
const CDN_CACHE_NAME = 'clear-maker-2b-cdn-v1';
const IMAGE_CACHE_NAME = 'cm2b-problem-images-v1';
const KEEP_CACHES = [CACHE_NAME, CDN_CACHE_NAME, IMAGE_CACHE_NAME];

const APP_ASSETS = [
    './',
    './index.html',
    `./student.css?v=${APP_VERSION}`,
    `./student.js?v=${APP_VERSION}`,
];

// バージョン付きURLで中身が変わらないCDN（ライブラリ・フォント）
const CDN_HOSTS = [
    'cdn.jsdelivr.net',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
];

self.addEventListener('install', event => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME).then(cache =>
            Promise.allSettled(
                APP_ASSETS.map(asset => cache.add(asset))
            )
        )
    );
});

self.addEventListener('activate', event => {
    // 古い版のキャッシュだけを消す。開いている画面の強制再読み込みはしない
    // （撮影済みの写真や添削結果が消えないよう、再読み込みのタイミングは画面側で決める）
    event.waitUntil(
        caches.keys()
            .then(names => Promise.all(
                names
                    .filter(name => KEEP_CACHES.indexOf(name) === -1)
                    .map(name => caches.delete(name))
            ))
            .then(() => self.clients.claim())
    );
});

function isVersionedAsset(url) {
    return url.searchParams.has('v') && /\.(js|css)$/.test(url.pathname);
}

// まずキャッシュから返し、裏で最新を取ってくる
function staleWhileRevalidate(event, cacheName) {
    return caches.open(cacheName).then(cache =>
        cache.match(event.request).then(cached => {
            const network = fetch(event.request)
                .then(response => {
                    if (response && response.ok) cache.put(event.request, response.clone());
                    return response;
                })
                .catch(() => cached);
            if (cached) {
                event.waitUntil(network.then(() => undefined, () => undefined));
                return cached;
            }
            return network;
        })
    );
}

// まずネットワーク、だめならキャッシュ（index.html など）
function networkFirst(event) {
    return fetch(event.request)
        .then(response => {
            if (response && response.ok) {
                const copy = response.clone();
                event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)));
            }
            return response;
        })
        .catch(() => caches.match(event.request, { ignoreSearch: true }));
}

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;

    const requestUrl = new URL(event.request.url);

    if (CDN_HOSTS.indexOf(requestUrl.hostname) !== -1) {
        event.respondWith(staleWhileRevalidate(event, CDN_CACHE_NAME));
        return;
    }

    if (requestUrl.origin !== self.location.origin) return;

    // ?v=1.4.91 のようにバージョンが付いたJS/CSSは中身が変わらないので、キャッシュを優先して即表示
    if (isVersionedAsset(requestUrl)) {
        event.respondWith(
            caches.match(event.request).then(cached => cached || networkFirst(event))
        );
        return;
    }

    event.respondWith(networkFirst(event));
});
