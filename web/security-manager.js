// Ported from TurboWarp scratch-gui src/containers/tw-security-manager.jsx (GPL-3.0).

const FETCHABLE_PROTOCOLS = [
    'http:',
    'https:',
    'data:',
    'blob:',
    'ws:',
    'wss:',
];

const VISITABLE_PROTOCOLS = [
    'http:',
    'https:',
    'data:',
    'blob:',
    'mailto:',
    'steam:',
    'calculator:',
];

const EMBEDDABLE_PROTOCOLS = [
    'http:',
    'https:',
    'data:',
    'blob:',
];

const TRUSTED_EXTENSION_PREFIXES = [
    'https://extensions.turbowarp.org/',
    'http://localhost:8000/',
];

const PERSISTED_UNSANDBOXED_KEY = 'tw:persisted_unsandboxed';

function getPersistedUnsandboxed() {
    try {
        return localStorage.getItem(PERSISTED_UNSANDBOXED_KEY) === 'true';
    } catch {
        return false;
    }
}

function setPersistedUnsandboxed(value) {
    try {
        localStorage.setItem(PERSISTED_UNSANDBOXED_KEY, value ? 'true' : 'false');
    } catch {
        // Storage may be unavailable.
    }
}

function parseURL(url, protocols) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (!protocols.includes(parsed.protocol)) {
        return null;
    }
    return parsed;
}

function isUntrustedPath(parsed) {
    return /^\/+cdn-cgi\//i.test(parsed.pathname);
}

export function installSecurityManager(vm, emit, isEmbedded = false) {
    const extensionsTrustedByUser = new Set();
    const unsandboxedByUrl = new Map();
    const projectApprovedExtensions = new Set();
    const fetchHostsTrustedByUser = new Set();
    const embedHostsTrustedByUser = new Set();

    let allowedAudio = false;
    let allowedVideo = false;
    let allowedReadClipboard = false;
    let allowedNotify = false;
    let allowedGeolocation = false;

    let generation = 0;
    let nextPromptId = 0;
    let modalLocked = false;
    const nextModalCallbacks = [];
    let activePrompt = null;

    const isTrustedExtension = url => (
        typeof url === 'string' && (
            TRUSTED_EXTENSION_PREFIXES.some(prefix => url.startsWith(prefix)) ||
            extensionsTrustedByUser.has(url)
        )
    );

    const isAlwaysTrustedForFetching = parsed => (
        isTrustedExtension(parsed.href) ||
        parsed.origin === 'https://turbowarp.org' ||
        parsed.origin.endsWith('.turbowarp.org') ||
        parsed.origin.endsWith('.turbowarp.xyz') ||
        parsed.origin === 'https://raw.githubusercontent.com' ||
        parsed.origin === 'https://gist.githubusercontent.com' ||
        parsed.origin === 'https://api.github.com' ||
        parsed.origin === 'https://gitlab.com' ||
        parsed.origin.endsWith('.srht.site') ||
        parsed.origin === 'https://api.gamejolt.com'
    );

    function resetPermissions() {
        fetchHostsTrustedByUser.clear();
        embedHostsTrustedByUser.clear();
        allowedAudio = false;
        allowedVideo = false;
        allowedReadClipboard = false;
        allowedNotify = false;
        allowedGeolocation = false;
        generation++;
        if (activePrompt) {
            const prompt = activePrompt;
            activePrompt = null;
            emit('securityManagerClose', {id: prompt.id});
            prompt.resolve({allowed: false, unsandboxed: false});
        }
    }

    vm.runtime.on('RUNTIME_DISPOSED', resetPermissions);

    async function acquireModalLock() {
        const myGeneration = generation;
        if (modalLocked) {
            await new Promise(resolve => {
                nextModalCallbacks.push(resolve);
            });
        } else {
            modalLocked = true;
        }

        let released = false;
        const releaseLock = () => {
            if (released) return;
            released = true;
            if (nextModalCallbacks.length > 0) {
                const next = nextModalCallbacks.shift();
                next();
            } else {
                modalLocked = false;
            }
        };

        const showModal = async (kind, data = {}) => {
            if (myGeneration !== generation) {
                releaseLock();
                return {allowed: false, unsandboxed: false};
            }
            const id = ++nextPromptId;
            const result = await new Promise(resolve => {
                activePrompt = {id, resolve};
                emit('securityManagerPrompt', {
                    id,
                    kind,
                    url: data.url ?? '',
                    name: data.name ?? '',
                    unsandboxed: Boolean(data.unsandboxed),
                    can_change_unsandboxed: Boolean(data.can_change_unsandboxed),
                });
            });
            releaseLock();
            if (myGeneration !== generation) {
                return {allowed: false, unsandboxed: false};
            }
            return result;
        };

        return {showModal, releaseLock};
    }

    function respond(id, allowed, unsandboxed) {
        if (!activePrompt || activePrompt.id !== id) return;
        const prompt = activePrompt;
        activePrompt = null;
        prompt.resolve({allowed: Boolean(allowed), unsandboxed: Boolean(unsandboxed)});
    }

    function trustCustomExtension(url, unsandboxed = false) {
        if (typeof url !== 'string' || !url) return;
        if (unsandboxed) {
            extensionsTrustedByUser.add(url);
            unsandboxedByUrl.set(url, true);
        } else {
            projectApprovedExtensions.add(url);
        }
    }

    function clearProjectApprovedExtensions() {
        projectApprovedExtensions.clear();
    }

    // Back/forward while a modal is open. Resolve it as denied and invalidate the
    // in-flight `showModal` generation so a late Allow cannot record a trust decision.
    function dismissActivePrompt() {
        generation += 1;
        if (!activePrompt) return;
        const prompt = activePrompt;
        activePrompt = null;
        emit('securityManagerClose', {id: prompt.id});
        prompt.resolve({allowed: false, unsandboxed: false});
    }

    const methods = {
        getSandboxMode(url) {
            if (isTrustedExtension(url) || unsandboxedByUrl.get(url) === true) {
                return 'unsandboxed';
            }
            return 'iframe';
        },

        async canLoadExtensionFromProject(url, isCurrent = null) {
            if (typeof url !== 'string' || !url) return false;
            if (isTrustedExtension(url) || projectApprovedExtensions.has(url)) {
                return true;
            }
            if (isEmbedded) {
                return false;
            }
            const {showModal, releaseLock} = await acquireModalLock();
            if (isTrustedExtension(url) || projectApprovedExtensions.has(url)) {
                releaseLock();
                return true;
            }
            const isData = url.startsWith('data:');
            const {allowed, unsandboxed} = await showModal('loadExtension', {
                url,
                unsandboxed: isData ? getPersistedUnsandboxed() : false,
                can_change_unsandboxed: isData,
            });
            // Navigation may have superseded this load while the prompt was open.
            // The trust write has to see that, or a late Allow sticks for the next project.
            if (typeof isCurrent === 'function' && !isCurrent()) {
                return false;
            }
            if (allowed) {
                if (isData) {
                    setPersistedUnsandboxed(unsandboxed);
                }
                if (isData && unsandboxed) {
                    extensionsTrustedByUser.add(url);
                    unsandboxedByUrl.set(url, true);
                } else {
                    projectApprovedExtensions.add(url);
                }
            }
            return allowed;
        },

        async canFetch(url) {
            const parsed = parseURL(url, FETCHABLE_PROTOCOLS);
            if (!parsed || isUntrustedPath(parsed)) {
                return false;
            }
            if (isAlwaysTrustedForFetching(parsed)) {
                return true;
            }
            const {showModal, releaseLock} = await acquireModalLock();
            const host = (
                parsed.protocol === 'http:' ||
                parsed.protocol === 'https:' ||
                parsed.protocol === 'ws:' ||
                parsed.protocol === 'wss:'
            ) ? parsed.host : null;
            if (host && fetchHostsTrustedByUser.has(host)) {
                releaseLock();
                return true;
            }
            const {allowed} = await showModal('fetch', {url: parsed.href});
            if (host && allowed) {
                fetchHostsTrustedByUser.add(host);
            }
            return allowed;
        },

        async canOpenWindow(url) {
            const parsed = parseURL(url, VISITABLE_PROTOCOLS);
            if (!parsed) return false;
            const {showModal} = await acquireModalLock();
            const {allowed} = await showModal('openWindow', {url: parsed.href});
            return allowed;
        },

        async canRedirect(url) {
            const parsed = parseURL(url, VISITABLE_PROTOCOLS);
            if (!parsed) return false;
            const {showModal} = await acquireModalLock();
            const {allowed} = await showModal('redirect', {url: parsed.href});
            return allowed;
        },

        async canRecordAudio() {
            if (!allowedAudio) {
                const {showModal} = await acquireModalLock();
                if (!allowedAudio) {
                    const {allowed} = await showModal('recordAudio');
                    allowedAudio = allowed;
                }
            }
            return allowedAudio;
        },

        async canRecordVideo() {
            if (!allowedVideo) {
                const {showModal} = await acquireModalLock();
                if (!allowedVideo) {
                    const {allowed} = await showModal('recordVideo');
                    allowedVideo = allowed;
                }
            }
            return allowedVideo;
        },

        async canReadClipboard() {
            if (!allowedReadClipboard) {
                const {showModal} = await acquireModalLock();
                if (!allowedReadClipboard) {
                    const {allowed} = await showModal('readClipboard');
                    allowedReadClipboard = allowed;
                }
            }
            return allowedReadClipboard;
        },

        async canNotify() {
            if (!allowedNotify) {
                const {showModal} = await acquireModalLock();
                if (!allowedNotify) {
                    const {allowed} = await showModal('notify');
                    allowedNotify = allowed;
                }
            }
            return allowedNotify;
        },

        async canGeolocate() {
            if (!allowedGeolocation) {
                const {showModal} = await acquireModalLock();
                if (!allowedGeolocation) {
                    const {allowed} = await showModal('geolocate');
                    allowedGeolocation = allowed;
                }
            }
            return allowedGeolocation;
        },

        async canEmbed(url) {
            const parsed = parseURL(url, EMBEDDABLE_PROTOCOLS);
            if (!parsed || isUntrustedPath(parsed)) return false;
            const host = (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.host : null;
            const {showModal, releaseLock} = await acquireModalLock();
            if (host && embedHostsTrustedByUser.has(host)) {
                releaseLock();
                return true;
            }
            const {allowed} = await showModal('embed', {url: parsed.href});
            if (host && allowed) {
                embedHostsTrustedByUser.add(host);
            }
            return allowed;
        },

        async canDownload(url, name) {
            const parsed = parseURL(url, FETCHABLE_PROTOCOLS);
            if (!parsed) return false;
            const {showModal} = await acquireModalLock();
            const {allowed} = await showModal('download', {
                url: parsed.href,
                name: String(name ?? ''),
            });
            return allowed;
        },
    };

    const sm = vm.extensionManager?.securityManager || vm.securityManager;
    if (sm) {
        Object.assign(sm, methods);
    }

    async function precheckProjectJson(projectJson, isCurrent = () => true) {
        if (!projectJson || typeof projectJson !== 'object') return true;
        const urlsObj = projectJson.extensionURLs;
        if (!urlsObj || typeof urlsObj !== 'object') return true;
        const current = typeof isCurrent === 'function' ? isCurrent : () => true;
        const urls = Object.values(urlsObj);
        // The approval write and its cleanup share this scope. A superseded load
        // must not leave the URL in the set for the next project: `canLoad` is
        // also token-checked, and a stale token clears anything it recorded.
        try {
            for (const url of urls) {
                if (typeof url !== 'string' || !url) continue;
                if (isTrustedExtension(url) || projectApprovedExtensions.has(url)) continue;
                const ok = await methods.canLoadExtensionFromProject(url, current);
                if (!current() || !ok) return false;
                projectApprovedExtensions.add(url);
            }
            if (!current()) return false;
            return true;
        } finally {
            if (!current()) clearProjectApprovedExtensions();
        }
    }

    return {
        isTrustedExtension,
        trustCustomExtension,
        clearProjectApprovedExtensions,
        precheckProjectJson,
        dismissActivePrompt,
        respond,
    };
}
