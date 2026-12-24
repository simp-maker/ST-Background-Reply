// In-memory registry of background jobs (one job = one generation request).

import { FINISHED, TAB_ID } from './utils.js';

/** @type {Map<string, any>} */
const jobs = new Map();
const listeners = new Set();
/** Jobs this page is done with; the server may still list them for a moment (or until the removal gets through). */
const gone = new Map();
let changeQueued = false;

export function onJobsChanged(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

export function emitChange() {
    if (changeQueued) return;
    changeQueued = true;
    queueMicrotask(() => {
        changeQueued = false;
        for (const fn of listeners) {
            try { fn(); } catch (error) { console.error('[BgReply] listener failed', error); }
        }
    });
}

export function allJobs() {
    return [...jobs.values()];
}

export function getJob(id) {
    return jobs.get(id) ?? null;
}

export function hasJob(id) {
    return jobs.has(id);
}

export function isFinished(job) {
    return FINISHED.has(job?.status);
}

/** Finished (kept as a separate name for the dock). */
export function isReceived(job) {
    return isFinished(job);
}

/** Runtime-only fields that never leave this tab. */
function runtime() {
    return {
        attached: false,        // SillyTavern itself is currently reading this response
        detachRequested: false, // we stopped ST on purpose (chat switch); the request keeps running
        stEof: false,           // ST received the whole response
        rawText: '',
        rawBytes: 0,
        decoder: null,
        raw: '',
        ctrl: null,
        handling: null,
        notified: false,
        preview: '',
        confirming: false,      // ST delivered it, we wait until the chat is saved
        finishedSeenAt: null,   // when this page learned that it is finished
        progressAt: Date.now(), // last time new data was seen
    };
}

export function createJob(meta) {
    const now = Date.now();
    const job = {
        id: meta.id,
        meta,
        status: 'running',
        httpStatus: null,
        error: null,
        bytes: 0,
        delivered: false,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
        local: {},
        ownerTab: TAB_ID,
        ...runtime(),
    };
    jobs.set(job.id, job);
    emitChange();
    return job;
}

/** Adds or updates a job from a plugin / storage record. Returns the job. */
export function upsertFromInfo(info) {
    if (gone.has(info.id)) return null;
    let job = jobs.get(info.id);
    if (!job) {
        if (!info.meta) return null;
        job = { ...info, local: info.local ?? {}, ownerTab: info.meta?.ownerTab ?? null, ...runtime() };
        if (isFinished(job)) job.finishedSeenAt = Date.now();
        applyRename(job);
        jobs.set(job.id, job);
        emitChange();
        return job;
    }
    let changed = false;
    if ((info.rev ?? 0) > (job.rev ?? 0)) {
        startOver(job, info.rev);
        job.status = info.status ?? job.status;
        changed = true;
    }
    if ((info.bytes ?? 0) > (job.bytes ?? 0)) job.progressAt = Date.now();
    for (const key of ['status', 'httpStatus', 'error', 'bytes', 'delivered', 'clientOpen', 'finishedAt', 'updatedAt', 'canRetry', 'attempts']) {
        if (info[key] !== undefined && job[key] !== info[key]) {
            // never move a job back from finished to running
            if (key === 'status' && isFinished(job) && !FINISHED.has(info.status)) continue;
            job[key] = info[key];
            changed = true;
        }
    }
    if (info.local && JSON.stringify(info.local) !== JSON.stringify(job.local)) {
        job.local = { ...job.local, ...info.local };
        applyRename(job);
        changed = true;
    }
    if (isFinished(job)) job.finishedSeenAt ??= Date.now();
    if (changed) emitChange();
    return job;
}

/** The server replaced the text (it asked the AI again): forget what was read of the old one. */
export function startOver(job, rev) {
    job.rev = rev;
    job.bytes = 0;
    job.rawText = '';
    job.rawBytes = 0;
    job.decoder = null;
    job.pipeRaw = undefined;
    job.pipeDone = false;
    job.finishedAt = null;
    job.finishedSeenAt = null;
    job.notified = false;
    job.previewTries = 0;
    job.preview = '';
    job.empty = false;
    job.progressAt = Date.now();
}

/** The chat file or character was renamed while the reply was on its way (local.rename wins over meta). */
export function applyRename(job) {
    const rename = job.local?.rename;
    if (!rename || !job.meta?.chat) return;
    if (rename.chatId) job.meta.chat.chatId = rename.chatId;
    if (rename.avatar) {
        const old = job.meta.chat.avatar;
        if (job.meta.chat.kind === 'char') job.meta.chat.avatar = rename.avatar;
        if (job.meta.speaker && (job.meta.chat.kind === 'char' || job.meta.speaker.avatar === old)) job.meta.speaker.avatar = rename.avatar;
    }
}

/** This page finished with the job: ignore it even if a poll still lists it. */
export function buryJob(id) {
    gone.set(id, 0);
    forgetJob(id);
}

export function isBuried(id) {
    return gone.has(id);
}

/** @returns {boolean} true if the removal of a buried job should be sent (again) now */
export function shouldResendRemoval(id) {
    if (!gone.has(id) || Date.now() - gone.get(id) < 8000) return false;
    gone.set(id, Date.now());
    return true;
}

export function forgetJob(id) {
    if (jobs.delete(id)) emitChange();
}
