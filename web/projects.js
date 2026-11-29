// Project data, web stores and token lookup follow TurboWarp scratch-gui (GPL-3.0).
import ScratchStorage from '@turbowarp/scratch-storage';
import defaultProject from './default-project/project.json';
import backdrop from './default-project/cd21514d0531fdffb22204e0ec5ed84a.svg?raw';
import costume from './default-project/dango-cat.svg?raw';
import {resolveRoute} from './routing.js';

const PROJECT_HOST = 'https://projects.scratch.mit.edu';
const ASSET_HOST = 'https://assets.scratch.mit.edu';
const METADATA_HOSTS = ['trampoline.turbowarp.org', 'trampoline.turbowarp.xyz'];

export function createStorage() {
    const storage = new ScratchStorage();
    const {AssetType, DataFormat} = storage;
    const encoder = new TextEncoder();
    storage.cache(AssetType.ImageVector, DataFormat.SVG, encoder.encode(backdrop),
        'cd21514d0531fdffb22204e0ec5ed84a');
    storage.cache(AssetType.ImageVector, DataFormat.SVG, encoder.encode(costume),
        '927d672925e7b99f7813735c484c6922');

    storage.addWebStore([AssetType.Project], asset => `${PROJECT_HOST}/${asset.assetId}`);
    storage.addWebStore([AssetType.ImageVector, AssetType.ImageBitmap, AssetType.Sound, AssetType.Font],
        asset => `${ASSET_HOST}/internalapi/asset/${asset.assetId}.${asset.dataFormat}/get/`);
    return storage;
}

export class ProjectUnsharedError extends Error {
    constructor(message = 'Project is unshared') {
        super(message);
        this.name = 'ProjectUnsharedError';
    }
}

export class ProjectUnavailableLegalReasons extends Error {
    constructor(message = 'Project is unavailable due to legal reasons', moreUrl = null) {
        super(message);
        this.name = 'ProjectUnavailableLegalReasons';
        this.moreUrl = moreUrl;
    }
}

export class ProjectFetchError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProjectFetchError';
    }
}

const NOINDEX_SELECTOR = 'meta[name="robots"][content="noindex"]';

/**
 * `tw-project-meta-fetcher-hoc.jsx:54-66` (`setIndexable`): a project page is
 * indexable once its metadata loaded, and carries `<meta name="robots"
 * content="noindex">` after a failed lookup (unshared, missing, legal).
 */
export function setIndexable(indexable) {
    if (typeof document === 'undefined') return;
    const tag = document.querySelector(NOINDEX_SELECTOR);
    if (indexable) {
        if (tag) tag.remove();
    } else if (!tag) {
        const meta = document.createElement('meta');
        meta.name = 'robots';
        meta.content = 'noindex';
        document.head.appendChild(meta);
    }
}

export async function fetchProjectMeta(id) {
    let firstError;
    const query = new URLSearchParams({rudebuster: Math.random()});
    for (const host of METADATA_HOSTS) {
        let response;
        try {
            response = await fetch(`https://${host}/api/projects/${id}?${query}`);
            if (response.status === 400 || response.status === 404) {
                throw new ProjectUnsharedError(`HTTP ${response.status}`);
            }
            if (response.status === 451) {
                const body = await response.json().catch(() => ({}));
                const moreUrl = typeof body?.url === 'string' ? body.url : null;
                throw new ProjectUnavailableLegalReasons('HTTP 451', moreUrl);
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            setIndexable(true);
            return data;
        } catch (error) {
            if (error instanceof ProjectUnsharedError || error instanceof ProjectUnavailableLegalReasons) {
                setIndexable(false);
                throw error;
            }
            if ([400, 404, 451].includes(response?.status)) {
                setIndexable(false);
                throw error;
            }
            firstError ??= error;
        }
    }
    // Both trampoline mirrors failed: the page must not be indexed either.
    setIndexable(false);
    throw firstError;
}

async function fetchProject(url) {
    const response = await fetch(url);
    if (!response.ok) throw new ProjectFetchError(`Could not load project: HTTP ${response.status}`);
    return response.arrayBuffer();
}

export function loadProjectUrl(url) {
    url = url.trim();
    if (!url) throw new Error('A project URL is required');
    if (!/^(https?|data):/i.test(url)) url = `https://${url}`;
    return fetchProject(url);
}

export async function loadProjectId(input, onMeta) {
    const [id, query] = input.replace(/^#/, '').split('?');
    if (id === '0') return defaultProject;
    if (!/^\d+$/.test(id)) throw new Error(`Invalid Scratch project ID: ${id}`);
    const explicitToken = new URLSearchParams(query).get('token') ??
        new URLSearchParams(location.search).get('token');
    let token = explicitToken;
    if (!token) {
        const meta = await fetchProjectMeta(id);
        onMeta?.(meta);
        token = meta?.project_token;
    } else if (typeof onMeta === 'function') {
        fetchProjectMeta(id).then(onMeta).catch(() => {});
    }
    const url = new URL(`${PROJECT_HOST}/${id}`);
    if (token) url.searchParams.set('token', token);
    return fetchProject(url);
}

export async function fetchFeaturedProjects(studioId = '27205657', offset = 0) {
    let firstError;
    const safeStudio = encodeURIComponent(String(studioId || '27205657'));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    for (const host of METADATA_HOSTS) {
        try {
            const response = await fetch(`https://${host}/api/studios/${safeStudio}/projects?offset=${safeOffset}`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const list = await response.json();
            if (!Array.isArray(list)) return [];
            return list
                .filter(item => item && item.id != null)
                .map(item => {
                    const id = String(item.id);
                    return {
                        id,
                        title: typeof item.title === 'string' ? item.title : '',
                        author: typeof item.username === 'string'
                            ? item.username
                            : (typeof item.author?.username === 'string' ? item.author.username : ''),
                        // `tw-studioview/studioview.js:305`: the featured cards ask
                        // for exactly the 144x108 thumbnail they paint.
                        thumbnail: `https://trampoline.turbowarp.org/thumbnails/${id}?width=144&height=108`,
                    };
                });
        } catch (error) {
            firstError ??= error;
        }
    }
    throw firstError ?? new Error('Could not fetch featured projects');
}

export function extractProjectIdFromLocation() {
    const {projectId} = resolveRoute({
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
        protocol: location.protocol,
    });
    return projectId;
}

export function parseRouteFromLocation(pathname = location.pathname, search = location.search, hash = location.hash) {
    const route = resolveRoute({pathname, search, hash, protocol: location.protocol});
    return {
        embedded: route.embedded,
        playerOnly: route.playerOnly,
        fullscreen: route.fullscreen,
        projectId: route.projectId,
    };
}

/**
 * `?project_url=` wins over the route project id, exactly like
 * `project-fetcher-hoc.jsx` (a project URL loads a project without an id).
 */
export function initialProject(onMeta) {
    const url = new URLSearchParams(location.search).get('project_url');
    if (url) return loadProjectUrl(url);
    const route = resolveRoute({
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
        protocol: location.protocol,
    });
    if (route.projectId) {
        const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?')) : '';
        return loadProjectId(`${route.projectId}${hashQuery}`, onMeta);
    }
    return defaultProject;
}

export {defaultProject};
