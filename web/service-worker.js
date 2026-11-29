function serviceWorkerAllowed() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
    const params = new URLSearchParams(location.search);
    if (params.get('pixeltest') === '1' || params.get('nosw') === '1') return false;
    return location.protocol === 'https:' || location.hostname === 'localhost';
}

export function registerServiceWorker() {
    if (!serviceWorkerAllowed()) return;
    const register = () => {
        navigator.serviceWorker.register('/sw.js', {scope: '/'}).catch(error => {
            console.warn('[RustWarp] Service Worker registration failed', error);
        });
    };
    if (document.readyState === 'complete') {
        register();
    } else {
        window.addEventListener('load', register, {once: true});
    }
}

// The first visit is never controlled by the Service Worker, so nothing the
// browser fetched has reached Cache Storage yet: a reload would pay the CDN for
// the HTML shell and every content-hashed bundle again. Once the editor is
// usable, hand the Service Worker the document path and the bundle URLs it has
// already downloaded. It stores them under the same keys the fetch handler
// uses, so the next load is served from Cache Storage instead of the network.
// This never runs before Editor Ready, so the cold critical path is unchanged.
export function scheduleServiceWorkerWarm() {
    if (!serviceWorkerAllowed()) return;
    const warm = () => {
        const controller = navigator.serviceWorker?.controller;
        if (!controller) return;
        const urls = new Set([`${location.origin}${location.pathname}`]);
        for (const element of document.querySelectorAll('script[src], link[rel="stylesheet"][href]')) {
            const value = element.src || element.href;
            try {
                const url = new URL(value, location.href);
                if (url.origin === location.origin) urls.add(url.href);
            } catch {
                // Ignore malformed URLs.
            }
        }
        controller.postMessage({type: 'rustwarp-warm', urls: [...urls]});
    };
    const idle = () => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(warm, {timeout: 1000});
        } else {
            setTimeout(warm, 0);
        }
    };
    // Stay clear of the first frames and of the costume-font idle fallback.
    setTimeout(idle, 500);
}
