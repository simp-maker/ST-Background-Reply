// Two ways to run a generation in the background:
//  - plugin: the server plugin holds the request (survives reloads, closing the tab, phone sleep)
//  - local:  this tab holds the request (survives chat switches only; a reload keeps the partial text)

import { getRequestHeaders } from '../../../../../script.js';
import {
    PLUGIN_BASE, PLUGIN_PROTOCOL, TAB_ID, baseFetch, delay, fetchTimeout, log, warn, abortError,
} from './utils.js';
import {
    allJobs, buryJob, emitChange, forgetJob, getJob, isBuried, isFinished, shouldResendRemoval, startOver, upsertFromInfo,
} from './jobs.js';
import { storeAll, storeDelete, storePut } from './store.js';

export const backend = {
    /** @type {'detecting'|'plugin'|'local'} */
    mode: 'detecting',
    /** @type {{version: string, protocol: number}|null} */
    plugin: null,
    /** Last problem seen with the plugin (shown in the settings panel). */
    pluginError: null,
    /** The last check got no clear answer (connection trouble), so "local" is only a guess. */
    unsure: false,
    /** server clock - this device's clock, in ms */
    clockOffset: 0,
    /** status requests that failed in a row */
    pollFailures: 0,
};

// Short at first: after a phone wakes up, the browser's old connections may all be dead, and each one
// has to time out before a new one is made. Longer when it keeps failing (slow connection).
const POLL_TIMEOUTS = [2500, 2500, 3000, 5000, 9000, 15000];

let lastProbe = 0;
/** How long a request may wait for the first data (set from the settings). */
let waitMinutes = () => 10;
/** Ask the AI again when a server restart cut off a reply (setting). */
let autoRetry = () => true;
const IDLE_MS = 3 * 60 * 1000;
// same as in the plugin: last event of a stream, or an error event
const STREAM_END = /data: ?\[DONE\]|"type": ?"message_stop"|^event: ?error|data: ?\{ ?"(error|type": ?"error)"/m;

export function initBackend(options) {
    waitMinutes = options.waitMinutes;
    autoRetry = options.autoRetry;
}

export function firstByteLimit() {
    return Math.min(60, Math.max(1, Number(waitMinutes()) || 10)) * 60000;
}

let hooks = {
    onProgress: (_job) => { },
    onFinished: (_job) => { },
    onVanished: (_job) => { }, // the server no longer has it: another tab or device dealt with it
};

export function setBackendHooks(next) {
    hooks = { ...hooks, ...next };
}

// ---------------------------------------------------------------------------
// Detection

/** One look at the plugin. @returns {Promise<'plugin'|'missing'|'unknown'>} */
async function probePlugin(timeout) {
    lastProbe = Date.now();
    try {
        const response = await fetchTimeout(`${PLUGIN_BASE}/ping`, { headers: getRequestHeaders(), cache: 'no-cache' }, timeout);
        if (response.ok) {
            const info = await response.json();
            backend.plugin = {
                version: String(info.version ?? '?'),
                protocol: Number(info.protocol ?? 0),
                canUpdate: !!info.canUpdate,       // plugin 1.2+, admin account
                pending: info.pending ?? null,     // newer version on disk, waiting for a restart
            };
            if (backend.plugin.protocol !== PLUGIN_PROTOCOL) {
                backend.pluginError = 'protocol';
                return 'missing';
            }
            if (backend.pluginError === 'protocol') backend.pluginError = null;
            return 'plugin';
        }
        if (response.status === 404) {
            backend.plugin = null;
            return 'missing';
        }
    } catch { /* no connection right now */ }
    return 'unknown';
}

/**
 * Finds out whether the plugin is there. A failed connection is not taken for "not installed":
 * replies would then only live in this tab although the plugin could keep them safe.
 */
export async function detectBackend() {
    let result = 'unknown';
    for (let i = 0; i < 3 && result === 'unknown'; i++) {
        if (i) await delay(700 * i);
        result = await probePlugin(5000);
    }
    backend.unsure = result === 'unknown';
    backend.mode = result === 'plugin' ? 'plugin' : 'local';
    log('mode:', backend.mode, backend.plugin ? `plugin v${backend.plugin.version}` : '', backend.unsure ? '(no answer, will check again)' : '');
    await loadLocalJobs(); // leftovers of browser-only jobs (also after the plugin got installed)
    emitChange();
    return backend.mode;
}

/** Browser mode: look again now and then (often after a failed check, rarely if it was "not installed"). */
export async function recheckBackend(force = false) {
    if (backend.mode !== 'local') return;
    if (!force && Date.now() - lastProbe < (backend.unsure ? 10000 : 300000)) return;
    const result = await probePlugin(force ? 3000 : 8000);
    if (result === 'unknown') return;
    backend.unsure = false;
    if (result === 'plugin') {
        backend.mode = 'plugin';
        log('plugin found, switching to plugin mode');
        emitChange();
    }
}

/** Asks again for the plugin's version (after a restart). */
export async function refreshPluginInfo() {
    const before = JSON.stringify(backend.plugin);
    const known = backend.plugin;
    await probePlugin(4000);
    backend.plugin ??= known; // restarting right now
    if (JSON.stringify(backend.plugin) !== before) emitChange();
}

/** One-click update: the plugin replaces its own file with the one in this extension's folder. */
export async function updatePlugin(folder, isGlobal) {
    const response = await fetchTimeout(`${PLUGIN_BASE}/update`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ folder, global: isGlobal }),
    }, 40000);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
    await refreshPluginInfo();
    return data;
}

// ---------------------------------------------------------------------------
// Starting a job. Returns the Response that SillyTavern will read.

/**
 * @param {any} job
 * @param {string} url Generation endpoint path
 * @param {RequestInit} init The request SillyTavern wanted to send (marker already removed from body)
 * @returns {Promise<Response>}
 */
export async function startJob(job, url, init) {
    if (backend.mode === 'local' && backend.unsure) await recheckBackend(true);
    job.meta.waitMinutes = Math.round(firstByteLimit() / 60000);
    job.progressAt = Date.now();
    // No clear answer from the plugin (busy server): try it anyway. If it is not installed the request
    // comes back as 404 and runs in this tab; the other way round a reload would lose the reply.
    if (backend.mode === 'plugin' || backend.unsure) {
        job.via = 'plugin';
        return await pluginStart(job, url, init);
    }
    job.via = 'local';
    return await localStart(job, url, init);
}

function serverRemove(id) {
    // keepalive: also gets through when the page is being closed
    return fetchTimeout(`${PLUGIN_BASE}/remove/${id}`, { method: 'POST', headers: getRequestHeaders(), body: '{}', keepalive: true }).catch(() => { });
}

function withMeta(body, meta) {
    const text = String(body);
    const end = text.lastIndexOf('}');
    if (end < 0) return text;
    const inner = text.slice(0, end).trimEnd();
    const sep = inner.endsWith('{') ? '' : ',';
    return `${inner}${sep}"__bgrMeta":${JSON.stringify(meta)}}`;
}

async function pluginStart(job, url, init) {
    const stSignal = init.signal ?? null;
    // If ST aborts while waiting for the first byte, this throws AbortError for ST,
    // but the plugin keeps the generation running.
    let response = await startRequest(job, url, init, stSignal);

    const isOurs = !!response.headers.get('x-bgr-job');
    if (!isOurs) {
        // Plugin route missing (not installed / disabled) or refused the job: send the request the normal way.
        warn('plugin did not take the job, falling back', response.status);
        if (response.status === 404) {
            backend.mode = 'local';
            backend.plugin = null;
            backend.unsure = false;
            emitChange();
            job.via = 'local';
            return await localStart(job, url, init);
        }
        forgetJob(job.id);
        return await baseFetch(url, init);
    }

    if (backend.mode !== 'plugin') {
        backend.mode = 'plugin';
        backend.unsure = false;
        probePlugin(8000).then(emitChange); // its version, for the settings panel
        emitChange();
    }

    if (response.status === 502 && response.headers.get('x-bgr-error') === 'loopback') {
        // The plugin could not reach SillyTavern over loopback. Run this one in the tab instead.
        backend.pluginError = 'loopback';
        emitChange();
        serverRemove(job.id);
        job.via = 'local';
        job.status = 'running';
        job.error = null;
        return await localStart(job, url, init);
    }

    job.httpStatus = response.status;
    if (!response.ok) {
        // ST shows the API error itself. Nothing to keep.
        job.status = 'error';
        job.handledByST = true;
        setTimeout(() => removeJob(job).catch(() => { }), 1500);
        return response;
    }

    return new Response(resumableBody(job, response.body, stSignal), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

/**
 * Sends the request to the plugin. If the connection is lost while waiting for the answer (phone
 * asleep, network change), the generation is still running on the server: pick it up from there.
 */
async function startRequest(job, url, init, stSignal) {
    const ctrl = new AbortController();
    const forward = () => ctrl.abort();
    if (stSignal?.aborted) throw abortError();
    stSignal?.addEventListener('abort', forward, { once: true });
    let lost = false;
    // The server has an answer for a while but our own request does not: the connection is dead.
    let waitingSince = 0;
    const watch = setInterval(() => {
        if (!job.httpStatus && !isFinished(job)) return;
        waitingSince ||= Date.now();
        if (Date.now() - waitingSince > 8000) {
            lost = true;
            ctrl.abort();
        }
    }, 1000);
    try {
        const response = await baseFetch(`${PLUGIN_BASE}/start?id=${encodeURIComponent(job.id)}&url=${encodeURIComponent(url)}`, {
            method: 'POST',
            headers: init.headers,
            body: withMeta(init.body, job.meta),
            signal: ctrl.signal,
            cache: 'no-cache',
        });
        // from here on ST's own signal has to cancel the body
        if (response.headers.get('x-bgr-job')) return response;
        // (a gateway in between may have given up while the plugin keeps working)
        if (response.status < 502) return response;
        return await rejoin(job, stSignal, 3) ?? response;
    } catch (error) {
        if (stSignal?.aborted) throw error;
        log('connection lost while waiting for the reply, asking the server', job.id, lost ? '(stalled)' : error?.message);
        const rejoined = await rejoin(job, stSignal, 40);
        if (stSignal?.aborted) throw abortError();
        if (rejoined) return rejoined;
        throw error;
    } finally {
        clearInterval(watch);
    }
}

/** Opens the live copy of a reply on the server. The answer has to start quickly, the body may take long. */
async function followRaw(job, from, stSignal) {
    const ctrl = new AbortController();
    if (stSignal?.aborted) throw abortError();
    stSignal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
        return await baseFetch(`${PLUGIN_BASE}/raw/${job.id}?from=${from}&follow=1`, {
            headers: getRequestHeaders(),
            signal: ctrl.signal,
            cache: 'no-cache',
        });
    } finally {
        clearTimeout(timer);
    }
}

/** @returns {Promise<Response|null>} the reply of a job that is already on the server, from its beginning */
async function rejoin(job, stSignal, attempts) {
    for (let i = 0; i < attempts; i++) {
        if (stSignal?.aborted) return null;
        if (i) await delay(Math.min(700 * i, 3000));
        try {
            // Wait until the AI answered, so the status is known.
            const probe = await fetchTimeout(`${PLUGIN_BASE}/raw/${job.id}?from=999999999`, { headers: getRequestHeaders(), cache: 'no-cache' }, 10000);
            if (probe.status === 404) return null; // never got there
            if (!probe.ok) continue;
            const status = probe.headers.get('x-bgr-status');
            // SillyTavern has nothing of this reply yet, so it can simply be requested again.
            if (status === 'interrupted' && autoRetry() && await retryJob(job)) {
                i = 0;
                continue;
            }
            const http = Number(probe.headers.get('x-bgr-http')) || (Number(probe.headers.get('x-bgr-bytes')) > 0 ? 200 : 0);
            if (status === 'running' && !http) {
                i = 0; // still waiting for the AI: keep looking (the server gives up after its time limit)
                await delay(1500);
                continue;
            }
            const response = await followRaw(job, 0, stSignal);
            if (!response.ok || !response.body) continue;
            const failed = status !== 'running' && status !== 'done' && !Number(probe.headers.get('x-bgr-bytes'));
            return new Response(response.body, {
                status: failed ? 502 : (http || 200),
                headers: { 'content-type': probe.headers.get('x-bgr-type') || (job.meta.stream ? 'text/event-stream' : 'application/json'), 'x-bgr-job': job.id },
            });
        } catch { /* try again */ }
    }
    return null;
}

/**
 * Body for SillyTavern that resumes from the plugin's stored copy if the connection drops
 * (e.g. a phone network change), so ST keeps streaming instead of failing.
 */
function resumableBody(job, body, stSignal) {
    let reader = body.getReader();
    const rev = job.rev || 0;
    let offset = 0;
    let attempts = 0;
    let lastRead = Date.now();
    let stop = null;
    const aborted = new Promise((_, reject) => { stop = reject; });
    aborted.catch(() => { });
    const onAbort = () => {
        stop(abortError());
        reader.cancel().catch(() => { });
    };
    if (stSignal?.aborted) onAbort();
    else stSignal?.addEventListener('abort', onAbort, { once: true });

    // A connection can die without an error (phone sleep, network change); reading would then wait
    // forever. If the server has more than we got, or is done, reconnect.
    const readOrStall = () => {
        let timer = null;
        const stalled = new Promise((_, reject) => {
            timer = setInterval(() => {
                const behind = isFinished(job) || (job.bytes || 0) > offset;
                if (behind && Date.now() - lastRead > 8000) reject(new Error('stalled connection'));
            }, 1000);
        });
        return Promise.race([reader.read(), stalled, aborted]).finally(() => clearInterval(timer));
    };

    return new ReadableStream({
        async pull(controller) {
            for (; ;) {
                try {
                    const { done, value } = await readOrStall();
                    if (stSignal?.aborted) {
                        controller.error(abortError());
                        return;
                    }
                    lastRead = Date.now();
                    if (done) {
                        job.stEof = true;
                        controller.close();
                        return;
                    }
                    offset += value.byteLength;
                    attempts = 0;
                    if (leftChat(job)) return; // SillyTavern must not write this into another chat
                    controller.enqueue(value);
                    return;
                } catch (error) {
                    if (stSignal?.aborted || job.detachRequested) {
                        controller.error(error);
                        return;
                    }
                    reader.cancel().catch(() => { });
                    if (++attempts > 8) {
                        job.stFailed = true;
                        controller.error(error);
                        return;
                    }
                    await delay(Math.min(500 * attempts, 3000));
                    if (stSignal?.aborted) {
                        controller.error(abortError());
                        return;
                    }
                    try {
                        const resumed = await followRaw(job, offset, stSignal);
                        if (!resumed.ok || !resumed.body) throw new Error(`resume failed: ${resumed.status}`);
                        if (resumed.headers.get('x-bgr-status') === 'interrupted' || Number(resumed.headers.get('x-bgr-rev') || 0) !== rev) {
                            // The server was restarted: the rest will not come, and a new request starts from
                            // the beginning. End it as an error, so the partial text is not taken for complete.
                            resumed.body.cancel().catch(() => { });
                            job.stFailed = true;
                            controller.error(new Error('The server was restarted while the reply was being generated.'));
                            return;
                        }
                        reader = resumed.body.getReader();
                        lastRead = Date.now();
                        log('stream resumed', job.id, 'from byte', offset);
                    } catch (resumeError) {
                        if (stSignal?.aborted) {
                            controller.error(resumeError);
                            return;
                        }
                        log('resume attempt failed', job.id, resumeError?.message);
                    }
                }
            }
        },
        cancel(reason) {
            try { reader.cancel(reason).catch(() => { }); } catch { /* ignore */ }
        },
    });
}

/** Set by capture.js: true (and ST is stopped) if the job's chat was left behind ST's back. */
let leftChat = (_job) => false;
export function setLeftChatCheck(fn) {
    leftChat = fn;
}

// ---------------------------------------------------------------------------
// Local (browser-only) mode

function localRecord(job) {
    return {
        id: job.id,
        meta: job.meta,
        status: job.status,
        httpStatus: job.httpStatus,
        error: job.error,
        bytes: job.bytes,
        delivered: job.delivered,
        createdAt: job.createdAt,
        updatedAt: Date.now(),
        finishedAt: job.finishedAt,
        local: job.local,
        raw: job.raw,
        ownerTab: job.ownerTab,
    };
}

const persistTimers = new Map();
function persistLocalSoon(job) {
    if (persistTimers.has(job.id)) return;
    persistTimers.set(job.id, setTimeout(() => {
        persistTimers.delete(job.id);
        if (getJob(job.id)) storePut(localRecord(job));
    }, 1000));
}

function persistLocal(job) {
    clearTimeout(persistTimers.get(job.id));
    persistTimers.delete(job.id);
    return storePut(localRecord(job));
}

async function loadLocalJobs() {
    const records = await storeAll();
    const now = Date.now();
    for (const record of records) {
        if (getJob(record.id)) continue;
        if (record.status === 'running') {
            const mine = record.ownerTab === TAB_ID;
            const stale = now - (record.updatedAt || 0) > 20000;
            if (mine || stale) {
                record.status = 'interrupted';
                record.error = 'The page was reloaded or closed while the reply was being generated.';
                record.finishedAt = now;
                await storePut(record);
            }
        }
        const job = upsertFromInfo(record);
        if (job) {
            job.raw = record.raw || '';
            job.via = 'local';
            job.fromStore = true;
        }
    }
}

/** Browser-only replies that another tab holds: follow them, or notice that the tab is gone. */
export async function refreshStoredJobs() {
    const watched = allJobs().filter(job => job.via === 'local' && job.fromStore && !isFinished(job));
    if (!watched.length) return;
    const records = new Map((await storeAll()).map(record => [record.id, record]));
    for (const job of watched) {
        const record = records.get(job.id);
        if (!record) {
            forgetJob(job.id);
            hooks.onVanished(job);
            continue;
        }
        if (record.status === 'running' && Date.now() - (record.updatedAt || 0) > 30000) {
            record.status = 'interrupted';
            record.error = 'The page was reloaded or closed while the reply was being generated.';
            record.finishedAt = Date.now();
            await storePut(record);
        }
        job.raw = record.raw || '';
        upsertFromInfo(record);
        if (isFinished(job)) hooks.onFinished(job);
        else hooks.onProgress(job);
    }
}

/**
 * Gives up on a browser-only request that gets no data any more. Counts only the time the page was
 * awake: after a phone wakes up the request gets its chance to deliver what is pending.
 */
function watchLocal(job, ctrl) {
    let quiet = 0;
    let last = Date.now();
    let bytes = job.bytes;
    const timer = setInterval(() => {
        if (isFinished(job) || !getJob(job.id)) {
            clearInterval(timer);
            return;
        }
        const now = Date.now();
        quiet += Math.min(now - last, 6000);
        last = now;
        if (job.bytes !== bytes) {
            bytes = job.bytes;
            quiet = 0;
        }
        if (quiet > 5000 && job.meta.stream && STREAM_END.test(job.raw.slice(-4000))) {
            job.sawEnd = true; // complete (or failed) but the connection was left open
            ctrl.abort();
            return;
        }
        if (quiet > (bytes > 0 ? IDLE_MS : firstByteLimit())) {
            job.stalled = true;
            ctrl.abort();
            return;
        }
        persistLocalSoon(job); // tells other tabs that this one is still alive
    }, 5000);
}

function localFailure(job, error) {
    if (job.sawEnd) {
        job.status = 'done';
    } else if (job.stalled) {
        job.status = 'error';
        job.error = job.bytes > 0 ? 'bgr:stalled' : 'bgr:no-answer';
    } else if (job.ctrl?.signal?.aborted) {
        job.status = 'aborted';
    } else {
        job.status = 'error';
        job.error = error?.message || String(error);
    }
}

function raceSignal(promise, signal, onAbort) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        let settled = false;
        const abort = () => {
            if (settled) return;
            settled = true;
            onAbort?.();
            reject(abortError());
        };
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
        promise.then(
            (value) => { if (!settled) { settled = true; signal.removeEventListener('abort', abort); resolve(value); } },
            (error) => { if (!settled) { settled = true; signal.removeEventListener('abort', abort); reject(error); } },
        );
    });
}

async function localStart(job, url, init) {
    const ctrl = new AbortController();
    job.ctrl = ctrl;
    job.status = 'running';
    const stSignal = init.signal ?? null;
    persistLocal(job);
    watchLocal(job, ctrl);

    const request = baseFetch(url, { ...init, signal: ctrl.signal });
    let response;
    try {
        response = await raceSignal(request, stSignal, () => {
            // ST stopped waiting before the API answered; keep the request alive on our own.
            request.then((r) => runDetached(job, r), (e) => failLocal(job, e));
        });
    } catch (error) {
        if (error?.name !== 'AbortError') failLocal(job, error);
        throw error;
    }

    job.httpStatus = response.status;
    if (!response.ok || !response.body) {
        job.status = 'error';
        job.handledByST = true;
        setTimeout(() => removeJob(job).catch(() => { }), 1500);
        return response;
    }

    const [forST, forUs] = response.body.tee();
    runLocal(job, forUs);
    return new Response(abortableBody(job, forST, stSignal), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

function abortableBody(job, stream, stSignal) {
    const reader = stream.getReader();
    let cancelled = false;
    return new ReadableStream({
        start(controller) {
            if (!stSignal) return;
            const onAbort = () => {
                cancelled = true;
                try { controller.error(abortError()); } catch { /* ignore */ }
                reader.cancel().catch(() => { });
            };
            if (stSignal.aborted) onAbort();
            else stSignal.addEventListener('abort', onAbort, { once: true });
        },
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (cancelled || leftChat(job)) return;
                if (done) {
                    job.stEof = true;
                    job.delivered = true;
                    controller.close();
                    return;
                }
                controller.enqueue(value);
            } catch (error) {
                if (!stSignal?.aborted) job.stFailed = true;
                try { controller.error(error); } catch { /* ignore */ }
            }
        },
        cancel() {
            reader.cancel().catch(() => { });
        },
    });
}

async function runDetached(job, response) {
    job.httpStatus = response.status;
    if (!response.ok || !response.body) {
        let text = '';
        try { text = await response.text(); } catch { /* ignore */ }
        job.status = 'error';
        job.error = text || `HTTP ${response.status}`;
        job.finishedAt = Date.now();
        await persistLocal(job);
        emitChange();
        hooks.onFinished(job);
        return;
    }
    runLocal(job, response.body);
}

async function runLocal(job, stream) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
        for (; ;) {
            const { done, value } = await reader.read();
            if (done) break;
            job.raw += decoder.decode(value, { stream: true });
            job.bytes += value.byteLength;
            persistLocalSoon(job);
            hooks.onProgress(job);
        }
        job.raw += decoder.decode();
        job.status = 'done';
    } catch (error) {
        localFailure(job, error);
    }
    job.finishedAt = Date.now();
    job.finishedSeenAt = Date.now();
    if (!getJob(job.id)) return; // removed meanwhile
    await persistLocal(job);
    emitChange();
    hooks.onFinished(job);
}

function failLocal(job, error) {
    if (isFinished(job)) return;
    localFailure(job, error);
    job.finishedAt = Date.now();
    job.finishedSeenAt = Date.now();
    persistLocal(job);
    emitChange();
    hooks.onFinished(job);
}

// ---------------------------------------------------------------------------
// Common operations

/** Pull job states from the plugin. Returns the list of known server ids, or null on failure. */
export async function refreshFromServer() {
    if (backend.mode !== 'plugin') return null;
    // jobs started while this list is on its way can't be in it
    const known = new Set(allJobs().map(job => job.id));
    try {
        const response = await fetchTimeout(`${PLUGIN_BASE}/jobs`, { headers: getRequestHeaders(), cache: 'no-cache' }, POLL_TIMEOUTS[Math.min(backend.pollFailures, POLL_TIMEOUTS.length - 1)]);
        backend.pollFailures = 0;
        if (!response.ok) {
            if (response.status === 404) {
                backend.mode = 'local';
                backend.plugin = null;
                backend.unsure = true; // it was there before: keep looking
                await loadLocalJobs();
                emitChange();
            }
            return null;
        }
        const data = await response.json();
        const serverNow = Number(data.now) || Date.parse(response.headers.get('date') || '');
        if (serverNow) backend.clockOffset = serverNow - Date.now();
        const ids = new Set();
        for (const info of data.jobs ?? []) {
            if (isBuried(info.id)) {
                // our removal did not get through (connection problem): send it again
                if (shouldResendRemoval(info.id)) serverRemove(info.id);
                continue;
            }
            ids.add(info.id);
            const before = getJob(info.id);
            const wasFinished = before ? isFinished(before) : false;
            const job = upsertFromInfo(info);
            if (!job) continue;
            job.via ??= 'plugin';
            job.seenOnServer = true;
            if (!wasFinished && isFinished(job)) hooks.onFinished(job);
            else if (!isFinished(job)) hooks.onProgress(job);
        }
        for (const job of allJobs()) {
            if (job.via !== 'plugin' || ids.has(job.id) || !known.has(job.id) || job.attached || job.confirming || job.handling) continue;
            if (job.seenOnServer) {
                // Removed elsewhere (another tab or device already applied it)
                forgetJob(job.id);
                hooks.onVanished(job);
            } else if (Date.now() - job.createdAt > 15000 && !isFinished(job)) {
                // The request never reached the server: say so instead of dropping it silently.
                job.via = 'local';
                job.raw = '';
                job.status = 'error';
                job.error = 'bgr:not-sent';
                job.finishedAt = job.finishedSeenAt = Date.now();
                emitChange();
                hooks.onFinished(job);
            }
        }
        return ids;
    } catch {
        backend.pollFailures++;
        return null;
    }
}

/** Reads the raw response text received so far (incrementally for plugin jobs). */
export function readRaw(job) {
    if (job.via !== 'plugin') return Promise.resolve(job.raw || '');
    // One read at a time: two at once would both append the same bytes.
    const run = (job.reading ?? Promise.resolve()).catch(() => { }).then(() => readRawNow(job));
    job.reading = run;
    return run;
}

async function readRawNow(job) {
    const from = job.rawBytes;
    const response = await fetchTimeout(`${PLUGIN_BASE}/raw/${job.id}?from=${from}`, {
        headers: getRequestHeaders(),
        cache: 'no-cache',
    }, 45000);
    if (!response.ok) throw new Error(`raw ${response.status}`);
    const rev = Number(response.headers.get('x-bgr-rev') || 0);
    if (rev > (job.rev || 0)) startOver(job, rev);
    if (rev !== (job.rev || 0) || job.rawBytes !== from) return await readRawNow(job); // the text was replaced meanwhile
    const buffer = await response.arrayBuffer();
    job.decoder ??= new TextDecoder();
    if (buffer.byteLength) {
        job.rawText += job.decoder.decode(buffer, { stream: true });
        job.rawBytes += buffer.byteLength;
    }
    const status = response.headers.get('x-bgr-status');
    if (status && ['done', 'error', 'aborted', 'interrupted'].includes(status) && Number(response.headers.get('x-bgr-bytes')) <= job.rawBytes) {
        job.rawText += job.decoder.decode();
        job.decoder = new TextDecoder();
    }
    return job.rawText;
}

export async function patchJob(job, local) {
    job.local = { ...job.local, ...local };
    if (job.via === 'plugin') {
        try {
            await fetchTimeout(`${PLUGIN_BASE}/patch/${job.id}`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ local }),
                keepalive: JSON.stringify(local).length < 30000,
            });
        } catch { /* ignore */ }
    } else {
        await persistLocal(job);
    }
}

/** Make sure only one tab/device applies a finished job. */
export async function claimJob(job) {
    if (job.via !== 'plugin') return true;
    try {
        const response = await fetchTimeout(`${PLUGIN_BASE}/claim/${job.id}`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ owner: TAB_ID }),
        });
        return response.ok;
    } catch {
        return false;
    }
}

export async function abortJob(job) {
    if (job.via === 'plugin') {
        try {
            await fetchTimeout(`${PLUGIN_BASE}/abort/${job.id}`, { method: 'POST', headers: getRequestHeaders(), body: '{}' });
        } catch { /* ignore */ }
    } else {
        try { job.ctrl?.abort(); } catch { /* ignore */ }
    }
}

/**
 * Lets the server send a request again that its restart cut off. The reply starts from the beginning.
 * @returns {Promise<boolean>} it is running (again)
 */
export async function retryJob(job) {
    try {
        const response = await fetchTimeout(`${PLUGIN_BASE}/retry/${job.id}`, { method: 'POST', headers: getRequestHeaders(), body: '{}' }, 10000);
        if (!response.ok && response.status !== 409) return false;
        const info = await response.json(); // (409: another tab was faster, or it can't be repeated)
        upsertFromInfo(info);
        return info.status === 'running';
    } catch {
        return false;
    }
}

/** Status of a finished job on the server ('done', 'error', …), '' if unknown. */
export async function finalStatus(job) {
    if (job.via !== 'plugin') return job.status;
    try {
        const response = await fetchTimeout(`${PLUGIN_BASE}/raw/${job.id}?from=999999999`, { headers: getRequestHeaders(), cache: 'no-cache' }, 8000);
        return response.ok ? (response.headers.get('x-bgr-status') || '') : '';
    } catch {
        return '';
    }
}

export async function removeJob(job) {
    buryJob(job.id);
    if (job.via === 'plugin') {
        await serverRemove(job.id);
    } else {
        try { job.ctrl?.abort(); } catch { /* ignore */ }
        await storeDelete(job.id);
    }
}
