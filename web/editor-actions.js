import RestorePoints from './restore-points.js';
import CloudProvider from './cloud-provider.js';
import {download, withExtension} from './download.js';

const PACKAGER = 'https://packager.turbowarp.org';
const USERNAME_KEY = 'tw:username';
const CLOUD_KEY = 'tw:cloud';

function readPreference(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

function writePreference(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Storage may be unavailable. */ }
}

function openURL(value) {
    const url = new URL(value, location.href);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Expected an HTTP(S) URL');
    window.open(url.href, '_blank', 'noopener,noreferrer');
}

function randomUsername() {
    return `player${Math.floor(1000 + Math.random() * 9000)}`;
}

export function editorActions(
    vm,
    stage,
    emit,
    enqueue,
    {
        restoreProject,
        title,
        projectId,
        canUseVm = () => true,
        isEmbedded = false,
        isPlayerOnly = false,
        urlUsername = null,
        cloudHost = null,
        security = null,
    },
) {
    let packager;
    let deletion;
    let changed = false;
    let restoreTimer;
    let hasEverEnteredEditor = !isPlayerOnly;
    let currentUsername = '';
    let hasCloudData = false;
    let cloudForceDisabled = false;
    let cloudEnabled = readPreference(CLOUD_KEY) !== 'false';
    let cloudProvider = null;

    const effectiveCloudHost = () => {
        if (cloudHost !== null) return cloudHost || null;
        return projectId() ? 'wss://clouddata.turbowarp.org' : null;
    };

    const canUseCloudVariables = () => Boolean(
        effectiveCloudHost() && !hasEverEnteredEditor && !cloudForceDisabled
    );

    const emitCloudState = () => {
        const available = canUseCloudVariables();
        emit('cloudVariablesChanged', {
            enabled: cloudEnabled,
            available,
            cloud_host: effectiveCloudHost(),
        });
    };

    function disconnectCloud() {
        if (cloudProvider) {
            cloudProvider.requestCloseConnection();
            cloudProvider = null;
            vm.setCloudProvider(null);
        }
    }

    // A new load clears the VM in place, and `installTargets` points cloud at the new stage
    // while `canUseVm()` is still false, so `HAS_CLOUD_DATA_UPDATE` and `syncCloudProvider`
    // cannot disconnect it then: the previous project's websocket would stay open and a
    // message in that window would write its values into the new stage. Close it before the
    // load touches the VM; `projectLoaded` reconnects from the new project's cloud data.
    function beginProjectLoad() {
        hasCloudData = false;
        disconnectCloud();
    }

    function syncCloudProvider() {
        if (!canUseVm()) return;
        const host = effectiveCloudHost();
        const pid = projectId();
        const shouldConnect = Boolean(
            host &&
            pid &&
            hasCloudData &&
            cloudEnabled &&
            !hasEverEnteredEditor &&
            !cloudForceDisabled
        );
        if (!shouldConnect) {
            disconnectCloud();
            emitCloudState();
            return;
        }
        if (cloudProvider &&
            cloudProvider.cloudHost.endsWith(host.replace(/^wss?:\/\//, '')) &&
            cloudProvider.projectId === String(pid)) {
            emitCloudState();
            return;
        }
        disconnectCloud();
        cloudProvider = new CloudProvider(host, vm, currentUsername, pid);
        cloudProvider.onInvalidUsername = () => {
            disconnectCloud();
            emit('openUsernameModal', {must_change: true});
        };
        vm.setCloudProvider(cloudProvider);
        emitCloudState();
    }

    function setCloudEnabled(enabled, opts = {}) {
        const persist = typeof opts === 'boolean' ? opts : (opts?.persist ?? true);
        const forceDisable = typeof opts === 'object' && opts !== null && Boolean(opts.forceDisable);
        if (forceDisable) {
            cloudForceDisabled = !enabled;
        }
        cloudEnabled = cloudForceDisabled ? false : Boolean(enabled);
        if (persist && !forceDisable) {
            writePreference(CLOUD_KEY, String(cloudEnabled));
        }
        syncCloudProvider();
    }

    function setUsername(username, persist = true) {
        if (typeof username !== 'string') throw new Error('Expected a username');
        if (username.length > 20 || !/^[a-zA-Z0-9_-]*$/.test(username)) {
            throw new Error('Invalid username');
        }
        currentUsername = username;
        vm.postIOData('userData', {username});
        if (persist) writePreference(USERNAME_KEY, username);
        emit('usernameChanged', {username});
        if (cloudProvider) {
            disconnectCloud();
            syncCloudProvider();
        }
    }

    if (urlUsername !== null && urlUsername.length <= 20 && /^[a-zA-Z0-9_-]*$/.test(urlUsername)) {
        setUsername(urlUsername, false);
    } else if (isEmbedded) {
        setUsername(randomUsername(), false);
    } else {
        setUsername(readPreference(USERNAME_KEY) ?? randomUsername(), true);
    }

    vm.runtime.on('HAS_CLOUD_DATA_UPDATE', has => {
        hasCloudData = Boolean(has);
        syncCloudProvider();
    });
    emitCloudState();

    function rememberDeletion(restore, kind) {
        if (typeof restore === 'function') {
            deletion = restore;
            emit('deletionChanged', {kind});
        }
    }

    const updateRestorePoints = async () => {
        try {
            const {restorePoints, totalSize} = await RestorePoints.getAllRestorePoints();
            const rawInterval = RestorePoints.readInterval();
            emit('restorePointsUpdated', {
                points: restorePoints.map(point => ({
                    id: point.id,
                    label: point.title,
                    created: point.created,
                    asset_count: Object.keys(point.assets || {}).length,
                    size_bytes: point.projectSize + point.thumbnailSize +
                        Object.values(point.assets).reduce((total, size) => total + size, 0),
                })),
                total_size: totalSize,
                interval_minutes: rawInterval < 0 ? 0 : Math.max(1, Math.round(rawInterval / 60000)),
            });
        } catch (error) {
            emit('restorePointsError', {message: String(error?.message ?? error)});
        }
    };

    const createRestorePoint = async type => {
        emit('restorePointStatus', {status: 'creating'});
        try {
            await RestorePoints.createRestorePoint(vm, title(), type);
            if (type === RestorePoints.TYPE_AUTOMATIC) await RestorePoints.removeExtraneousRestorePoints();
            changed = false;
            emit('restorePointStatus', {status: 'success'});
            await updateRestorePoints();
        } catch (error) {
            emit('restorePointStatus', {status: 'error'});
            throw error;
        }
    };

    function scheduleRestore() {
        clearTimeout(restoreTimer);
        if (!hasEverEnteredEditor) return;
        const interval = RestorePoints.readInterval();
        if (interval <= 0) return;
        restoreTimer = setTimeout(async () => {
            if (hasEverEnteredEditor && changed) {
                await enqueue(() => createRestorePoint(RestorePoints.TYPE_AUTOMATIC), 'Automatic restore point');
            }
            scheduleRestore();
        }, interval);
    }

    function markEnteredEditor() {
        if (hasEverEnteredEditor) return;
        hasEverEnteredEditor = true;
        scheduleRestore();
        syncCloudProvider();
    }

    vm.on('PROJECT_CHANGED', () => {
        if (!hasEverEnteredEditor) return;
        changed = true;
    });
    if (hasEverEnteredEditor) {
        scheduleRestore();
    }

    window.addEventListener('message', event => {
        if (event.origin !== PACKAGER || !packager || event.source !== packager ||
                event.data?.p4?.type !== 'ready-for-import') return;
        const post = (type, extra, transfer = []) => event.source.postMessage({p4: {type, ...extra}}, PACKAGER, transfer);
        post('start-import');
        enqueue(async () => {
            try {
                const name = withExtension(title(), '.sb3');
                const data = await vm.saveProjectSb3('arraybuffer');
                post('finish-import', {name, data}, [data]);
            } catch (error) {
                post('cancel-import');
                throw error;
            }
        }, 'Export to Packager');
    });

    return {
        rememberDeletion,
        markEnteredEditor,
        beginProjectLoad,
        setCloudEnabled,
        emitCloudState,
        projectLoaded() {
            deletion = null;
            changed = false;
            hasCloudData = Boolean(vm.runtime.hasCloudData?.());
            emit('deletionChanged', {kind: null});
            syncCloudProvider();
        },
        raw: {
            openURL,
            'tw.openPackager': () => {
                const params = new URLSearchParams({import_from: location.origin});
                packager = window.open(`${PACKAGER}/?${params}`);
            },
            'tw.openProjectPage': () => {
                const id = projectId();
                if (id) openURL(`https://scratch.mit.edu/projects/${id}/`);
            },
            'tw.restoreDeleted': async () => {
                if (!deletion) return;
                await deletion();
                deletion = null;
                emit('deletionChanged', {kind: null});
            },
            'tw.changeUsername': setUsername,
            'tw.setUsername': setUsername,
            'tw.resetUsername': () => setUsername(randomUsername(), true),
            'tw.toggleCloudVariables': () => {
                setCloudEnabled(!cloudEnabled, {persist: true});
            },
            setExtensionUnsandboxed: (...urls) => {
                if (urls.some(url => typeof url !== 'string' || !url.startsWith('data:'))) {
                    throw new Error('Explicit unsandboxed trust requires a local extension');
                }
                urls.forEach(url => security?.trustCustomExtension?.(url, true));
            },
            'procedures.enableReturn': () => emit('procedureReturnsEnabled'),
            'restorePoints.list': updateRestorePoints,
            'restorePoints.create': () => createRestorePoint(RestorePoints.TYPE_MANUAL),
            'restorePoints.getThumbnail': async id => {
                try {
                    const bytes = await RestorePoints.getThumbnailBytes(id);
                    emit('restorePointThumbnail', {id, png: Array.from(bytes)});
                } catch {
                    emit('restorePointThumbnail', {id, png: null});
                }
            },
            'restorePoints.load': id => restoreProject(async () => {
                const {title: name, blob} = await RestorePoints.exportRestorePoint(id);
                return {data: await blob.arrayBuffer(), title: name};
            }),
            'restorePoints.export': async id => {
                try {
                    const {title: name, blob} = await RestorePoints.exportRestorePoint(id);
                    download(blob, withExtension(name, '.sb3'));
                } finally {
                    emit('restorePointExported', {id});
                }
            },
            'restorePoints.delete': async id => {
                try {
                    await RestorePoints.deleteRestorePoint(id);
                    await updateRestorePoints();
                } catch (error) {
                    emit('restorePointsError', {message: String(error?.message ?? error)});
                }
            },
            'restorePoints.deleteAll': async () => {
                try {
                    await RestorePoints.deleteAllRestorePoints();
                    await updateRestorePoints();
                } catch (error) {
                    emit('restorePointsError', {message: String(error?.message ?? error)});
                }
            },
            'restorePoints.setInterval': minutes => {
                if (!Number.isFinite(minutes) || minutes < 0) throw new Error('Expected a restore interval in minutes');
                RestorePoints.setInterval(minutes === 0 ? -1 : minutes * 60000);
                scheduleRestore();
                return updateRestorePoints();
            },
            'stageEyedropper.start': () => stage.setEyedropper(true),
            'stageEyedropper.cancel': () => stage.setEyedropper(false),
            'stageEyedropper.sample': (x, y) => stage.sampleColor(x, y),
        },
    };
}
