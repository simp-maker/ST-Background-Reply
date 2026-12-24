// ST-Background-Reply — server plugin
// Keeps chat generation requests alive on the server, independent of the browser tab.
// The browser sends the generation request to /api/plugins/st-bg-reply/start instead of
// SillyTavern's own endpoint; this plugin replays it to SillyTavern over loopback (with the
// same cookie / CSRF token / basic auth), streams the reply back to the browser while also
// writing it to disk, and does NOT abort when the browser disconnects (reload, chat switch,
// phone sleep). The extension later fetches the stored reply and puts it into the chat.
//
// Installed by the extension's installer into SillyTavern/plugins/st-bg-reply/.
// Requires `enableServerPlugins: true` in config.yaml.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.3.0';
export const PROTOCOL = 1;

export const info = {
    id: 'st-bg-reply',
    name: 'Background Reply',
    description: 'Runs chat generations in the background so replies survive page reloads, chat switches and phone sleep. Companion plugin of the ST-Background-Reply extension.',
};

const ALLOWED_TARGETS = new Set([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
]);
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;     // finished jobs are deleted after 30 days
const MEMORY_KEEP_MS = 2 * 60 * 1000;          // raw bytes stay in memory 2 min after finishing
const MAX_RAW_BYTES = 64 * 1024 * 1024;        // safety cap per job
const CLAIM_MS = 60 * 1000;
const HEARTBEAT_MS = 10 * 1000;                // a running job's file is refreshed this often
const MAX_ATTEMPTS = 2;                        // how often a reply cut off by a server restart is requested again
const JOB_DIR_NAME = 'bg-reply-jobs';
// A request whose AI connection died silently never ends by itself (SillyTavern keeps the response open).
const FIRST_BYTE_MS = 10 * 60 * 1000;          // no answer at all from the AI API
const IDLE_MS = 3 * 60 * 1000;                 // the reply had started but nothing came for this long
const AFTER_END_MS = 5 * 1000;                 // the stream said it is complete but was not closed

/** @type {Map<string, any>} key = `${dir}|${id}` */
const active = new Map();

function log(...args) {
    console.log('[st-bg-reply]', ...args);
}

function jobDir(req) {
    const root = req.user?.directories?.root || path.join(process.cwd(), 'data', 'default-user');
    const dir = path.join(root, JOB_DIR_NAME);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function jsonPath(dir, id) { return path.join(dir, `${id}.json`); }
function rawPath(dir, id) { return path.join(dir, `${id}.raw`); }
/** The request itself: only exists while it is running, or after a restart cut it off. */
function reqPath(dir, id) { return path.join(dir, `${id}.req`); }
/** What was received before the request was sent again. */
function prevPath(dir, id) { return path.join(dir, `${id}.prev`); }

function publicInfo(job) {
    return {
        id: job.id,
        status: job.status,
        httpStatus: job.httpStatus ?? null,
        error: job.error ?? null,
        bytes: job.bytes ?? 0,
        delivered: !!job.delivered,
        clientOpen: !!job.clientOpen || !!job.followers?.size,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        finishedAt: job.finishedAt ?? null,
        meta: job.meta ?? null,
        local: job.local ?? {},
        rev: job.rev ?? 0,           // the stored text was replaced this many times
        attempts: job.attempts ?? 0, // requested again this many times
        canRetry: job.status === 'interrupted' && (job.attempts ?? 0) < MAX_ATTEMPTS && fs.existsSync(reqPath(job.dir, job.id)),
        pid: job.pid ?? null,
        target: job.target ?? null,
        stream: !!job.stream,
    };
}

/** Write + rename, so a crash can't leave a half-written file (the reply would be unreadable). */
function writeJson(file, object) {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(object));
    fs.renameSync(temp, file);
}

function persist(job) {
    if (job.removed) return;
    try {
        job.updatedAt = Date.now();
        writeJson(jsonPath(job.dir, job.id), publicInfo(job));
    } catch (error) {
        log('persist failed', job.id, error?.message);
    }
}

let persistTimers = new Map();
function persistSoon(job) {
    if (persistTimers.has(job)) return;
    persistTimers.set(job, setTimeout(() => {
        persistTimers.delete(job);
        persist(job);
    }, 1500));
}

function readStored(dir, id) {
    try {
        return JSON.parse(fs.readFileSync(jsonPath(dir, id), 'utf8'));
    } catch {
        return null;
    }
}

function getJob(dir, id) {
    const mem = active.get(`${dir}|${id}`);
    if (mem) return mem;
    const stored = settleStored(dir, id, readStored(dir, id));
    if (!stored) return null;
    return { ...stored, dir, inMemory: false };
}

/** A second SillyTavern on the same data folder may be generating it: only its own process knows. */
function runsElsewhere(stored) {
    if (!stored.pid || stored.pid === process.pid || Date.now() - (stored.updatedAt || 0) > 4 * HEARTBEAT_MS) return false;
    try {
        process.kill(stored.pid, 0); // signal 0: only asks whether the process exists
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

/** "running" on disk but not in memory: the server was restarted while the reply was being generated. */
function settleStored(dir, id, stored) {
    if (stored?.status !== 'running' || runsElsewhere(stored)) return stored;
    stored.status = 'interrupted';
    stored.finishedAt = stored.finishedAt || Date.now();
    stored.error = stored.error || 'SillyTavern server restarted while the reply was being generated.';
    try {
        const size = (file) => (fs.existsSync(file) ? fs.statSync(file).size : 0);
        if (size(prevPath(dir, id)) > size(rawPath(dir, id))) {
            // cut off again, and earlier than the first time
            fs.renameSync(prevPath(dir, id), rawPath(dir, id));
            stored.rev = (stored.rev || 0) + 1;
        }
        stored.bytes = size(rawPath(dir, id));
    } catch { /* keep what is known */ }
    try { writeJson(jsonPath(dir, id), stored); } catch { /* ignore */ }
    return stored;
}

function deleteFiles(dir, id) {
    for (const file of [jsonPath(dir, id), rawPath(dir, id), reqPath(dir, id), prevPath(dir, id)]) {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
}

function loopbackHosts(req) {
    const local = String(req.socket?.localAddress || '');
    const mapped = local.startsWith('::ffff:') ? local.slice(7) : local;
    const isV4 = mapped.includes('.');
    const list = isV4 ? ['127.0.0.1', '::1'] : ['::1', '127.0.0.1'];
    if (mapped && !list.includes(mapped)) list.push(mapped);
    return list;
}

function pickHeaders(req, length) {
    const headers = {
        'content-type': 'application/json',
        'content-length': String(length),
        'accept': req.headers['accept'] || '*/*',
    };
    for (const name of ['cookie', 'x-csrf-token', 'authorization', 'host', 'user-agent', 'accept-language']) {
        if (req.headers[name]) headers[name] = req.headers[name];
    }
    return headers;
}

function finish(job, status, error = null) {
    if (job.finished) return;
    job.finished = true;
    clearInterval(job.watchdog);
    job.status = status;
    if (error) job.error = String(error).slice(0, 4000);
    job.finishedAt = Date.now();
    const better = betterText(job);
    if (better) {
        job.chunks = [better];
        job.bytes = better.length;
        job.httpStatus = 200;
        job.rev++;
    }
    let called = false;
    const done = () => {
        if (called) return;
        called = true;
        if (!job.removed) {
            try {
                if (better) fs.writeFileSync(rawPath(job.dir, job.id), better);
                fs.rmSync(prevPath(job.dir, job.id), { force: true });
                fs.rmSync(reqPath(job.dir, job.id), { force: true });
            } catch (error) {
                log('cleanup failed', job.id, error?.message);
            }
        }
        persist(job);
        for (const follower of job.followers) {
            try { follower.end(); } catch { /* ignore */ }
        }
        job.followers.clear();
        setTimeout(() => {
            job.chunks = null;
            active.delete(`${job.dir}|${job.id}`);
        }, MEMORY_KEEP_MS).unref?.();
    };
    if (job.rawStream && !job.rawStream.destroyed) {
        job.rawStream.end(done);
        setTimeout(done, 3000).unref?.();
    } else {
        done();
    }
}

/**
 * The second request failed as well: what the first one brought is worth more than nothing.
 * @returns {Buffer|null} the text to go back to
 */
function betterText(job) {
    if (!job.attempts || job.removed || job.status === 'done') return null;
    try {
        const text = fs.readFileSync(prevPath(job.dir, job.id));
        const failed = job.httpStatus && (job.httpStatus < 200 || job.httpStatus >= 300);
        return text.length && (failed || text.length > job.bytes) ? text : null;
    } catch {
        return null; // there was no first part
    }
}

/** Ends jobs that would otherwise look like they are being generated forever. */
function startWatchdog(job) {
    job.lastDataAt = Date.now();
    job.watchdog = setInterval(() => {
        if (job.finished || job.removed) {
            clearInterval(job.watchdog);
            return;
        }
        const quiet = Date.now() - job.lastDataAt;
        if (Date.now() - job.updatedAt > HEARTBEAT_MS) persist(job);
        if (job.sawEnd && quiet > AFTER_END_MS) {
            finish(job, 'done');
        } else if (quiet > (job.bytes > 0 ? IDLE_MS : job.firstByteMs)) {
            log('no data, giving up', job.id);
            finish(job, 'error', job.bytes > 0 ? 'bgr:stalled' : 'bgr:no-answer');
        } else {
            return;
        }
        upReq_destroy(job);
        closeClient(job);
    }, 2000);
    job.watchdog.unref?.();
}

// Last event of a stream, or an error event (the API does not always close the connection after those).
const END_RE = /data: ?\[DONE\]|"type": ?"message_stop"|^event: ?error|data: ?\{ ?"(error|type": ?"error)"/m;

/** A job that is about to be requested. Without `res` nobody is listening yet. */
function newJob({ id, dir, target, meta, stream, res = null, local = {}, createdAt = Date.now(), attempts = 0, rev = 0 }) {
    const job = {
        id,
        dir,
        target,
        meta,
        local,
        status: 'running',
        createdAt,
        updatedAt: Date.now(),
        finishedAt: null,
        bytes: 0,
        chunks: [],
        followers: new Set(),
        res,
        clientOpen: !!res,
        delivered: false,
        finished: false,
        inMemory: true,
        stream,
        attempts,
        rev,
        pid: process.pid,
        rawStream: fs.createWriteStream(rawPath(dir, id), { flags: 'w' }),
        firstByteMs: Math.min(60, Math.max(1, Number(meta?.waitMinutes) || FIRST_BYTE_MS / 60000)) * 60000,
    };
    job.rawStream.on('error', (error) => log('raw write failed', id, error?.message));
    active.set(`${dir}|${id}`, job);
    persist(job);
    return job;
}

function startUpstream(req, job, payload) {
    const hosts = loopbackHosts(req);
    const port = req.socket?.localPort;
    const secure = !!req.socket?.encrypted;
    const transport = secure ? https : http;
    const headers = pickHeaders(req, payload.length);

    const attempt = (index) => {
        const host = hosts[index];
        const upReq = transport.request({
            host,
            port,
            method: 'POST',
            path: job.target,
            headers,
            agent: false,
            rejectUnauthorized: false, // loopback to our own (possibly self-signed) server
        });
        job.upReq = upReq;

        upReq.on('response', (upRes) => onUpstreamResponse(job, upRes));
        upReq.on('error', (error) => {
            if (job.abortRequested) {
                finish(job, 'aborted');
                closeClient(job);
                return;
            }
            const code = error?.code;
            if (!job.gotResponse && ['ECONNREFUSED', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) && index + 1 < hosts.length) {
                attempt(index + 1);
                return;
            }
            log('upstream error', job.id, code || error?.message);
            if (!job.gotResponse && job.clientOpen && !job.res.headersSent) {
                try {
                    job.res.statusCode = 502;
                    job.res.setHeader('content-type', 'text/plain; charset=utf-8');
                    job.res.setHeader('x-bgr-job', job.id);
                    job.res.setHeader('x-bgr-error', 'loopback');
                    job.res.end(`Background Reply plugin could not reach SillyTavern over loopback: ${code || error?.message}`);
                } catch { /* ignore */ }
            }
            finish(job, 'error', code || error?.message || 'upstream error');
            closeClient(job);
        });
        upReq.end(payload);
    };

    attempt(0);
}

function onUpstreamResponse(job, upRes) {
    job.gotResponse = true;
    job.upRes = upRes;
    job.httpStatus = upRes.statusCode;
    const contentType = upRes.headers['content-type'] || 'application/octet-stream';
    job.contentType = contentType;
    const ok = upRes.statusCode >= 200 && upRes.statusCode < 300;
    const errorChunks = [];

    if (job.clientOpen) {
        try {
            const res = job.res;
            res.statusCode = upRes.statusCode;
            if (upRes.statusMessage) res.statusMessage = upRes.statusMessage;
            res.setHeader('content-type', contentType);
            res.setHeader('cache-control', 'no-cache, no-transform');
            res.setHeader('x-accel-buffering', 'no');
            res.setHeader('x-bgr-job', job.id);
            res.flushHeaders?.();
        } catch { /* ignore */ }
    }
    persist(job);

    upRes.on('data', (chunk) => {
        if (!ok && errorChunks.length < 64) errorChunks.push(chunk);
        job.bytes += chunk.length;
        job.lastDataAt = Date.now();
        if (job.stream) {
            const recent = (job.tail || '') + chunk.toString('latin1');
            if (END_RE.test(recent)) job.sawEnd = true;
            job.tail = recent.slice(-60);
        }
        if (job.chunks) job.chunks.push(chunk);
        job.rawStream?.write(chunk);
        if (job.clientOpen) {
            try {
                job.res.write(chunk);
                job.res.flush?.();
            } catch { /* client went away */ }
        }
        for (const follower of job.followers) {
            try { follower.write(chunk); follower.flush?.(); } catch { /* ignore */ }
        }
        if (job.bytes > MAX_RAW_BYTES) {
            job.abortRequested = true;
            job.error = 'Reply exceeded the size limit of the background plugin.';
            upReq_destroy(job);
        }
        persistSoon(job);
    });

    upRes.on('end', () => {
        const status = job.abortRequested ? 'aborted' : (ok ? 'done' : 'error');
        const errorText = ok ? null : Buffer.concat(errorChunks).toString('utf8') || `HTTP ${upRes.statusCode}`;
        finish(job, status, errorText);
        if (job.clientOpen) {
            try {
                job.res.on('finish', () => {
                    job.delivered = true;
                    persist(job);
                });
                job.res.end();
            } catch { /* ignore */ }
        }
    });

    upRes.on('error', (error) => {
        finish(job, job.abortRequested ? 'aborted' : 'error', error?.message || 'stream error');
        closeClient(job);
    });

    upRes.on('aborted', () => {
        finish(job, job.abortRequested ? 'aborted' : 'error', 'upstream aborted');
        closeClient(job);
    });
}

function upReq_destroy(job) {
    try { job.upReq?.destroy(); } catch { /* ignore */ }
    try { job.upRes?.destroy(); } catch { /* ignore */ }
}

function closeClient(job) {
    if (!job.clientOpen) return;
    job.clientOpen = false;
    try { job.res.end(); } catch { /* ignore */ }
}

function listJobs(dir) {
    const out = [];
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return out; }
    const now = Date.now();
    for (const file of files) {
        const id = file.slice(0, -5);
        const mem = active.get(`${dir}|${id}`);
        if (mem) {
            out.push(publicInfo(mem));
            continue;
        }
        const stored = settleStored(dir, id, readStored(dir, id));
        if (!stored) continue;
        if (stored.status === 'running') { // in another process
            out.push(stored);
            continue;
        }
        stored.clientOpen = false;
        const age = now - (stored.finishedAt || stored.createdAt || now);
        if (age > KEEP_MS) {
            deleteFiles(dir, id);
            continue;
        }
        out.push(publicInfo({ ...stored, dir }));
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return out;
}

function sendRaw(job, from, follow, res) {
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('x-accel-buffering', 'no');
    res.setHeader('x-bgr-status', job.status);
    res.setHeader('x-bgr-bytes', String(job.bytes || 0));
    res.setHeader('x-bgr-rev', String(job.rev || 0));
    if (job.httpStatus) res.setHeader('x-bgr-http', String(job.httpStatus));
    if (job.contentType) res.setHeader('x-bgr-type', job.contentType);

    if (job.inMemory !== false && job.chunks) {
        const all = Buffer.concat(job.chunks);
        res.statusCode = 200;
        res.flushHeaders?.();
        if (from < all.length) res.write(all.subarray(from));
        if (follow && !job.finished) {
            res.flush?.();
            job.followers.add(res);
            res.on('close', () => job.followers.delete(res));
            return;
        }
        res.end();
        return;
    }

    const file = rawPath(job.dir, job.id);
    if (!fs.existsSync(file)) {
        res.statusCode = 200;
        res.end();
        return;
    }
    const size = fs.statSync(file).size;
    res.statusCode = 200;
    if (from >= size) {
        res.end();
        return;
    }
    fs.createReadStream(file, { start: from }).on('error', () => res.destroy()).pipe(res);
}

// ---------------------------------------------------------------------------
// Updating this plugin from the copy that comes with the installed extension

const SELF = fileURLToPath(import.meta.url);
let pendingVersion = null; // written to disk, active after the next restart

function isAdmin(req) {
    return !!req.user?.profile?.admin;
}

/** Only the plugin file inside an installed extension folder can be the source: no URL, no free path. */
function updateSource(req, folder, isGlobal) {
    const name = String(folder || '');
    if (!name || name !== path.basename(name) || name.startsWith('.') || /[\\/:\0]/.test(name)) return null;
    const base = isGlobal
        ? path.join(process.cwd(), 'public', 'scripts', 'extensions', 'third-party')
        : req.user?.directories?.extensions;
    if (!base) return null;
    const file = path.join(base, name, 'server-plugin', 'index.mjs');
    return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

function syntaxOk(file) {
    return new Promise((resolve) => {
        execFile(process.execPath, ['--check', file], { timeout: 20000 }, (error) => resolve(!error));
    });
}

async function updateSelf(req, res) {
    if (!isAdmin(req)) return res.status(403).json({ error: 'admin' });
    const source = updateSource(req, req.body?.folder, !!req.body?.global);
    if (!source) return res.status(404).json({ error: 'source' });
    const temp = path.join(path.dirname(SELF), `.update-${process.pid}.mjs`);
    try {
        const text = fs.readFileSync(source, 'utf8');
        const version = /^export const VERSION = '([^']+)';/m.exec(text)?.[1];
        if (!version || !text.includes(`id: '${info.id}'`)) return res.status(400).json({ error: 'invalid' });
        if (version === VERSION) return res.json({ ok: true, version, restart: false });
        fs.writeFileSync(temp, text);
        if (!(await syntaxOk(temp))) return res.status(400).json({ error: 'invalid' });
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const backup = path.join(process.cwd(), 'backups', `${info.id}-plugin`, stamp, info.id);
        fs.mkdirSync(backup, { recursive: true });
        fs.copyFileSync(SELF, path.join(backup, 'index.mjs'));
        fs.renameSync(temp, SELF);
        pendingVersion = version;
        log(`updated on disk: v${VERSION} -> v${version} (restart SillyTavern to use it)`);
        return res.json({ ok: true, version, restart: true });
    } catch (error) {
        log('update failed', error?.message);
        return res.status(500).json({ error: 'write', message: String(error?.code || error?.message || error) });
    } finally {
        try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    }
}

/**
 * @param {import('express').Router} router
 */
export async function init(router) {
    router.get('/ping', (req, res) => {
        res.json({ ok: true, version: VERSION, protocol: PROTOCOL, canUpdate: isAdmin(req), pending: pendingVersion });
    });

    router.post('/update', updateSelf);

    router.post('/start', (req, res) => {
        const id = String(req.query?.id || '');
        const target = String(req.query?.url || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        if (!ALLOWED_TARGETS.has(target)) return res.status(400).send('Target not allowed');

        let dir;
        try { dir = jobDir(req); } catch (error) { return res.status(500).send(String(error?.message || error)); }
        if (active.has(`${dir}|${id}`) || fs.existsSync(jsonPath(dir, id))) return res.status(409).send('Duplicate job id');

        const body = (req.body && typeof req.body === 'object') ? req.body : {};
        const meta = body.__bgrMeta ?? null;
        delete body.__bgrMeta;
        const payload = Buffer.from(JSON.stringify(body), 'utf8');

        const job = newJob({ id, dir, target, meta, stream: !!body.stream, res });
        // Needed to ask again if this server goes down meanwhile; deleted when the reply is complete.
        try { fs.writeFileSync(reqPath(dir, id), payload, { mode: 0o600 }); } catch (error) { log('request not stored', id, error?.message); }

        // The browser going away must NOT stop the generation.
        res.on('close', () => {
            if (!res.writableFinished) job.clientOpen = false;
        });

        startWatchdog(job);
        startUpstream(req, job, payload);
    });

    // Sends a request again that a server restart cut off (with the login of whoever asks for it now).
    router.post('/retry/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const dir = jobDir(req);
        const stored = getJob(dir, id);
        if (!stored) return res.status(404).send('Not found');
        if (stored.inMemory !== false || !publicInfo(stored).canRetry) return res.status(409).json(publicInfo(stored));
        let payload;
        try {
            payload = fs.readFileSync(reqPath(dir, id));
            // keep the longest text received so far
            const raw = rawPath(dir, id);
            const prev = prevPath(dir, id);
            const size = (file) => (fs.existsSync(file) ? fs.statSync(file).size : -1);
            if (size(raw) > size(prev)) fs.renameSync(raw, prev);
        } catch (error) {
            return res.status(500).send(String(error?.message || error));
        }
        const job = newJob({
            id, dir, target: stored.target, meta: stored.meta, local: stored.local, createdAt: stored.createdAt,
            stream: !!stored.stream, attempts: (stored.attempts || 0) + 1, rev: (stored.rev || 0) + 1,
        });
        log('asking the AI again after a restart', id);
        startWatchdog(job);
        startUpstream(req, job, payload);
        res.json(publicInfo(job));
    });

    router.get('/jobs', (req, res) => {
        try {
            res.json({ version: VERSION, protocol: PROTOCOL, now: Date.now(), jobs: listJobs(jobDir(req)) });
        } catch (error) {
            res.status(500).send(String(error?.message || error));
        }
    });

    router.get('/raw/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const job = getJob(jobDir(req), id);
        if (!job) return res.status(404).send('Not found');
        const from = Math.max(0, Number(req.query?.from) || 0);
        const follow = String(req.query?.follow || '') === '1';
        sendRaw(job, from, follow, res);
    });

    router.post('/patch/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const dir = jobDir(req);
        const job = getJob(dir, id);
        if (!job) return res.status(404).send('Not found');
        const patch = req.body?.local;
        if (patch && typeof patch === 'object') {
            job.local = { ...(job.local || {}), ...patch };
        }
        if (job.inMemory === false) {
            try { writeJson(jsonPath(dir, id), publicInfo(job)); } catch { /* ignore */ }
        } else {
            persist(job);
        }
        res.json(publicInfo(job));
    });

    router.post('/claim/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const dir = jobDir(req);
        const job = getJob(dir, id);
        if (!job) return res.status(404).send('Not found');
        const owner = String(req.body?.owner || '');
        const claim = job.local?.claim;
        if (claim && claim.owner !== owner && Date.now() - (claim.at || 0) < CLAIM_MS) {
            return res.status(409).json({ claimedBy: claim.owner });
        }
        job.local = { ...(job.local || {}), claim: { owner, at: Date.now() } };
        if (job.inMemory === false) {
            try { writeJson(jsonPath(dir, id), publicInfo(job)); } catch { /* ignore */ }
        } else {
            persist(job);
        }
        res.json({ ok: true });
    });

    router.post('/abort/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const job = active.get(`${jobDir(req)}|${id}`);
        if (job && !job.finished) {
            job.abortRequested = true;
            upReq_destroy(job);
            finish(job, 'aborted');
            closeClient(job);
        }
        res.json({ ok: true });
    });

    router.post('/remove/:id', (req, res) => {
        const id = String(req.params.id || '');
        if (!ID_RE.test(id)) return res.status(400).send('Invalid job id');
        const dir = jobDir(req);
        const key = `${dir}|${id}`;
        const job = active.get(key);
        if (job) {
            job.removed = true; // nothing may write this job's files any more
            if (!job.finished) {
                job.abortRequested = true;
                upReq_destroy(job);
                closeClient(job);
            }
            job.finished = true;
            clearInterval(job.watchdog);
            for (const follower of job.followers) {
                try { follower.end(); } catch { /* ignore */ }
            }
            active.delete(key);
            try { job.rawStream?.destroy(); } catch { /* ignore */ }
        }
        deleteFiles(dir, id);
        setTimeout(() => deleteFiles(dir, id), 500).unref?.();
        res.json({ ok: true });
    });

    log(`v${VERSION} loaded (protocol ${PROTOCOL})`);
}

export async function exit() {
    for (const job of active.values()) {
        if (!job.finished) {
            job.finished = true; // nothing may touch it any more, e.g. the upstream socket closing
            clearInterval(job.watchdog);
            // A clean end would look like a complete reply to the browser.
            job.clientOpen = false;
            try { job.res?.destroy(); } catch { /* ignore */ }
            for (const follower of job.followers) {
                try { follower.destroy(); } catch { /* ignore */ }
            }
            // the write stream may not get to flush before the process ends
            try { if (job.chunks) fs.writeFileSync(rawPath(job.dir, job.id), Buffer.concat(job.chunks)); } catch { /* ignore */ }
            // stays "running" on disk: the next start sees that it was cut off (settleStored)
            try { writeJson(jsonPath(job.dir, job.id), publicInfo(job)); } catch { /* ignore */ }
            upReq_destroy(job);
        }
    }
}

export default { info, init, exit };
