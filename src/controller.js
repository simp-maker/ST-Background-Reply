// Decides what happens with each background job: live preview, applying to the open chat,
// or a corner notification for chats that are not open.

import { chat, isGenerating, reloadCurrentChat } from '../../../../../script.js';
import { eventSource, event_types } from '../../../../events.js';
import {
    backend, setBackendHooks, refreshFromServer, refreshStoredJobs, recheckBackend, firstByteLimit,
    readRaw, patchJob, claimJob, abortJob, removeJob, retryJob,
} from './backend.js';
import { allJobs, applyRename, emitChange, getJob, isBuried, isFinished, onJobsChanged } from './jobs.js';
import { parseRaw } from './parse.js';
import {
    alreadyInChat, appendReply, discardPlaceholder, fillJob, findMarker, hasOtherReply, isStamped, listMarkers,
    markerIdsInChat, placeJob, processResult, removeLiveBadge, removeStaleBadges, scrollToMessage, showLive,
} from './apply.js';
import {
    chatKeyString, currentChatKey, isChatOpen, isChatReady, loadSerial, loadedAt, saveVerified,
} from './chatstate.js';
import { getActiveJob, settleActive } from './capture.js';
import { browserNotify, playDing, render as renderDock } from './notify.js';
import {
    dropWaiter, hasAnyWaiter, hasWaiter, initPipeline, isPipeline, liveText, orphanTextOf, pipelineReady,
    removeCard, renderCard, shouldAdoptOrphan, stopPipeline, tryDeliver,
} from './pipeline.js';
import { openChat } from './nav.js';
import { asUser } from './persona.js';
import { TAB_ID, delay, escapeHtml, log, plainPreview, warn } from './utils.js';

const pageStartedAt = Date.now();
let getSettings = () => ({});
let applyChain = Promise.resolve();
let applyDepth = 0;
let presentMarkers = new Set();
let pendingScroll = null; // { key, until }
let idleTicks = 0;
const lastLive = new Map();
const liveTimers = new Map();

export function applyBusy() {
    return applyDepth > 0;
}

export async function applyIdle() {
    for (let i = 0; i < 20 && applyDepth > 0; i++) {
        await applyChain;
        await delay(0);
    }
}

function exclusive(fn) {
    applyDepth++;
    // (no task may block the following ones forever)
    const guarded = () => Promise.race([Promise.resolve().then(fn), delay(120000)]);
    const run = applyChain.then(guarded).catch(error => warn('task failed', error)).finally(() => { applyDepth--; });
    applyChain = run;
    return run;
}

function ownedHere(job) {
    return job.meta?.ownerTab === TAB_ID || job.ownerTab === TAB_ID;
}

/**
 * SillyTavern is not reading this reply anywhere: we left the chat, the page was closed, …
 * (clientOpen comes from plugin 1.1; without it only our own jobs are known for sure)
 */
function isDetachedForUs(job) {
    return !!job.local?.detached || ownedHere(job) || job.clientOpen === false;
}

/**
 * May this tab write the reply into its copy of the chat? A tab that loaded the chat before the
 * message was sent (a PC tab left open while you write on the phone) has an old copy: writing
 * there would misplace the reply and overwrite the newer chat.
 */
function hasFreshCopy(job) {
    if (ownedHere(job)) return true;
    return loadedAt() + backend.clockOffset > job.createdAt;
}

export function isNotifiable(job) {
    if (!job?.meta?.chat) return false;
    if (isPipeline(job)) {
        if (isChatOpen(job.meta.chat) || job.handledByST) return false;
        if (job.local?.unplaced || job.local?.dismissed || job.local?.dropped) return false;
        if (hasWaiter(job)) {
            if (!job.suspended) return false;
            if (pipelineReady(job)) return true;
            return getSettings().showRunning !== false;
        }
        // nobody waits for it any more (page reloaded): show this tab's running ones
        return !isFinished(job) && ownedHere(job) && getSettings().showRunning !== false;
    }
    if (job.attached || job.handledByST || job.confirming) return false;
    if (job.local?.dropped || job.local?.dismissed || job.local?.unplaced) return false;
    if (isChatOpen(job.meta.chat)) return false;
    if (isFinished(job)) {
        if (isBeingConfirmed(job)) return false;
        if (job.status === 'aborted' && job.local?.stoppedByUser && !job.preview) return false;
        return true;
    }
    if (getSettings().showRunning === false) return false;
    return isDetachedForUs(job);
}

export function initController({ settings }) {
    getSettings = settings;

    setBackendHooks({
        onProgress: (job) => scheduleLive(job),
        onFinished: (job) => route(job),
        onVanished,
    });
    initPipeline({
        onProgress: (job) => scheduleLive(job),
        onSettled: () => poll(), // fetch the final status right away
    });

    onJobsChanged(() => renderDock());

    eventSource.on(event_types.CHAT_CHANGED, () => {
        lastLive.clear();
        renderDock();
        setTimeout(async () => {
            presentMarkers = markerIdsInChat();
            for (const job of allJobs()) route(job);
            renderDock();
            await cleanOrphans();
        }, 60);
    });
    eventSource.on(event_types.CHAT_RENAMED, onChatRenamed);
    eventSource.on(event_types.CHARACTER_RENAMED, onCharacterRenamed);

    // a /gen waiting for SillyTavern to be idle again can go on right away
    const onGenerationOver = () => { if (hasAnyWaiter()) setTimeout(poll, 400); };
    eventSource.on(event_types.GENERATION_ENDED, onGenerationOver);
    eventSource.on(event_types.GENERATION_STOPPED, onGenerationOver);

    const onDeleted = () => setTimeout(checkDeletedMarkers, 0);
    eventSource.on(event_types.MESSAGE_DELETED, onDeleted);
    eventSource.on(event_types.MESSAGE_SWIPE_DELETED, onDeleted);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) poll();
    });

    pollLoop();
}

/** Called by capture when ST stopped reading a reply that keeps going. */
export function onReleased(job) {
    if (isChatReady(job.meta.chat) && findMarker(job.id)) presentMarkers.add(job.id);
    emitChange();
    setTimeout(() => route(job), 0);
}

function strip(name) {
    return String(name ?? '').replace(/\.jsonl$/, '');
}

/** The reply has to find its chat under the new name. */
function onChatRenamed({ avatarId, groupId, oldFileName, newFileName } = {}) {
    for (const job of allJobs()) {
        const key = job.meta?.chat;
        if (!key || key.chatId !== strip(oldFileName)) continue;
        if (key.kind === 'group' ? String(key.groupId) !== String(groupId) : key.avatar !== avatarId) continue;
        rename(job, { chatId: strip(newFileName) });
    }
}

function onCharacterRenamed(oldAvatar, newAvatar) {
    for (const job of allJobs()) {
        if (job.meta?.chat?.kind === 'char' && job.meta.chat.avatar === oldAvatar) rename(job, { avatar: newAvatar });
    }
}

function rename(job, change) {
    job.local.rename = { ...(job.local.rename ?? {}), ...change };
    applyRename(job);
    patchJob(job, { rename: job.local.rename });
    emitChange();
    setTimeout(() => route(job), 300);
}

/** Another tab or device already took care of this reply (or removed it). */
function onVanished(job) {
    log('handled elsewhere', job.id);
    if (isPipeline(job)) {
        dropWaiter(job);
        removeCard(job);
        return;
    }
    if (!isChatReady(job.meta.chat)) return;
    const loc = findMarker(job.id);
    if (loc) removeLiveBadge(loc.index);
    // Our copy of the chat does not have the reply; the next save here would overwrite it.
    if (loc || ownedHere(job)) requestReload(job.meta.chat);
}

let reloadWanted = null;
function requestReload(key) {
    reloadWanted = { key: chatKeyString(key), serial: loadSerial() };
    reloadIfWanted();
}

function isEditingMessage() {
    return !!document.querySelector('#curEditTextarea, .reasoning_edit_textarea');
}

/** Reads the open chat from the server again, when nothing is going on in it. */
function reloadIfWanted() {
    if (!reloadWanted) return;
    if (reloadWanted.key !== chatKeyString(currentChatKey()) || reloadWanted.serial !== loadSerial()) {
        reloadWanted = null; // the chat was left or loaded again meanwhile
        return;
    }
    if (isGenerating() || applyBusy() || isEditingMessage() || getActiveJob()) return;
    reloadWanted = null;
    log('reloading the chat, it was changed elsewhere');
    reloadCurrentChat().catch(error => warn('reload failed', error));
}

/**
 * Placeholders ("...") whose reply no longer exists anywhere (expired, removed on another device,
 * left over by a version that lost the reply): they would look like "still generating" forever.
 */
async function cleanOrphans() {
    const serial = loadSerial();
    if (!isChatReady(currentChatKey()) || !listMarkers().length) return;
    if (backend.unsure) return;
    if (backend.mode === 'plugin' && !(await refreshFromServer())) return;
    await exclusive(async () => {
        const key = currentChatKey();
        if (serial !== loadSerial() || !isChatReady(key) || isGenerating()) return;
        let removed = 0;
        for (const mark of listMarkers()) {
            if (getJob(mark.id) || isBuried(mark.id)) continue;
            // may belong to another browser without the plugin: give it time
            if (backend.mode !== 'plugin' && mark.at && Date.now() - mark.at < 3600000) continue;
            const msg = chat[mark.index];
            const text = Array.isArray(msg?.swipes) ? msg.swipes[mark.swipe] : msg?.mes;
            if (['...', '', undefined].includes(text)) removed++;
            presentMarkers.delete(mark.id);
            const loc = findMarker(mark.id);
            if (loc) await discardPlaceholder({ id: mark.id, meta: { chat: key } }, loc);
        }
        if (removed) {
            toastr.info('받아 둔 내용이 없는 답장 자리("...")를 지웠어요. 필요하면 다시 생성해 주세요.', '백그라운드 답장', { timeOut: 8000 });
        }
    });
}

/**
 * Finished while SillyTavern was reading it in another tab: that tab removes the job as soon as its
 * chat is saved. Only step in if that does not happen.
 */
function isBeingConfirmed(job) {
    if (job.confirming) return true;
    if (job.local?.detached || ownedHere(job) || job.clientOpen === false) return false;
    // this copy of the chat was loaded well after the reply was finished and does not have it
    if (isChatReady(job.meta.chat) && loadedAt() + backend.clockOffset > (job.finishedAt || 0) + 8000) return false;
    return Date.now() - (job.finishedSeenAt || 0) < 15000;
}

function checkDeletedMarkers() {
    if (!isChatReady(currentChatKey())) return;
    const now = markerIdsInChat();
    for (const id of presentMarkers) {
        if (now.has(id)) continue;
        const job = getJob(id);
        if (!job || !isChatOpen(job.meta.chat) || job.handling) continue;
        // The user deleted the message/swipe this reply was going into: drop the reply.
        log('placeholder deleted by user, dropping', id);
        job.local.dropped = true;
        if (!isFinished(job)) abortJob(job);
        removeJob(job);
    }
    presentMarkers = new Set([...now].filter(id => getJob(id)));
}

// ---------------------------------------------------------------------------

export function route(job) {
    if (job && isPipeline(job)) {
        routePipeline(job);
        return;
    }
    if (!job || !getJob(job.id) || job.attached || job.confirming || job.handledByST || job.handling) return;
    const open = isChatOpen(job.meta.chat);

    if (isFinished(job)) {
        if (job.local?.dropped) {
            removeJob(job);
            return;
        }
        if (retryInterrupted(job)) return;
        if (job.local?.unplaced) {
            // look again whenever the chat is loaded anew (only for replies kept by this version)
            if (job.local.unplaced !== 2 || !isChatReady(job.meta.chat) || job.triedSerial === loadSerial()) return;
        }
        if (isBeingConfirmed(job)) return;

        if (!open) {
            notifyFinished(job);
            return;
        }
        if (!isChatReady(job.meta.chat)) return; // still loading: CHAT_CHANGED or the next poll comes back here
        if (Date.now() < (job.retryAt || 0)) return;
        if (!hasFreshCopy(job)) {
            // Old copy of the chat: get the current one first (only in the tab the user is looking at).
            if (!document.hidden) requestReload(job.meta.chat);
            return;
        }
        job.handling = exclusive(() => applyFinished(job)).finally(() => { job.handling = null; });
        return;
    }

    if (isDetachedForUs(job) && open) scheduleLive(job);
}

const RETRY_WITHIN = 12 * 60 * 60 * 1000;

/**
 * A server restart cut this reply off: have it requested again instead of settling for half of it.
 * @returns {boolean} true if that is happening (the job is running again soon)
 */
function retryInterrupted(job) {
    if (job.retrying) return true;
    if (job.status !== 'interrupted' || !job.canRetry || getSettings().autoRetry === false) return false;
    if (job.local?.dropped || job.local?.dismissed || job.local?.unplaced || job.local?.stoppedByUser || job.stopRequested) return false;
    if ((job.retryFailures || 0) >= 3 || Date.now() + backend.clockOffset - job.createdAt > RETRY_WITHIN) return false;
    askAgain(job);
    return true;
}

/** @returns {Promise<boolean>} */
export async function askAgain(job) {
    if (job.retrying) return false;
    job.retrying = true;
    const ok = await retryJob(job);
    job.retrying = false;
    if (ok) {
        log('requested again after a server restart', job.id);
        toastr.info('실리태번 서버가 재시작돼서 답장이 끊겼어요. 처음부터 다시 받고 있어요.', `${escapeHtml(speakerName(job))}의 답장`, { timeOut: 6000 });
    } else {
        job.retryFailures = (job.retryFailures || 0) + 1;
    }
    emitChange();
    poll();
    return ok;
}

function routePipeline(job) {
    if (!getJob(job.id) || job.handledByST || job.handling) return;
    const open = isChatOpen(job.meta.chat);
    if (retryInterrupted(job)) return;
    if (hasWaiter(job)) {
        if (pipelineReady(job)) {
            if (open && !isChatReady(job.meta.chat)) return; // still loading
            if (open) {
                // (already inside the exclusive chain, so "busy" must not block it)
                job.handling = exclusive(() => tryDeliver(job, { applyBusy: () => false }))
                    .finally(() => { job.handling = null; });
            } else {
                notifyFinished(job);
            }
        } else if (open) {
            scheduleLive(job);
        }
        return;
    }
    // Nobody waits for this /gen any more (the page was reloaded).
    if (isFinished(job)) {
        if (job.local?.unplaced) return;
        if (job.local?.dropped || job.local?.stoppedByUser) {
            removeJob(job);
            return;
        }
        if (shouldAdoptOrphan(job)) {
            job.handling = exclusive(() => adoptOrphan(job)).finally(() => { job.handling = null; });
        }
        return;
    }
    if (ownedHere(job) && open) scheduleLive(job);
}

async function adoptOrphan(job) {
    let raw = '';
    try {
        raw = await readRaw(job);
    } catch {
        return;
    }
    removeCard(job);
    const text = orphanTextOf(job, raw);
    if (!text.trim()) {
        await removeJob(job);
        return;
    }
    job.local.unplaced = true;
    job.local.text = text;
    job.local.pipelineOrphan = true;
    await patchJob(job, { unplaced: true, text, pipelineOrphan: true });
    emitChange();
    if (ownedHere(job)) {
        toastr.info('페이지가 새로고침돼서 /gen 다음 단계(QR 후처리 등)는 이어서 실행하지 못했어요. 결과 텍스트는 확장 설정 → 백그라운드 답장 → 보관함에 있어요.', '/gen 결과 보관', { timeOut: 12000 });
    }
}

async function notifyFinished(job) {
    if (job.notified) return;
    job.notified = true;
    try {
        const raw = isPipeline(job) && job.pipeDone ? job.pipeRaw : await readRaw(job);
        const parsed = parseRaw(job.meta, raw, { partial: false });
        job.preview = plainPreview(parsed.text);
        if (!job.preview && job.status === 'done') {
            // "successful" answer without any text: an error the API sent with status 200
            job.empty = true;
            job.error = errorMessage(job, parsed);
        }
    } catch {
        // connection trouble: read it again later
        job.previewTries = (job.previewTries || 0) + 1;
        if (job.previewTries < 6) job.notified = false;
        if (job.previewTries > 1) return;
    }
    emitChange();
    if (!isNotifiable(job)) return;
    const fresh = (job.finishedAt || Date.now()) > pageStartedAt - 3000;
    if (fresh && !job.rang && (job.preview || (job.status === 'done' && !job.empty))) {
        job.rang = true;
        const settings = getSettings();
        if (settings.sound) playDing();
        if (settings.browserNotify) browserNotify(job, job.preview);
    }
}

export function errorMessage(job, parsed) {
    if (parsed?.tools) return '도구 호출(function calling) 응답은 백그라운드에서 처리할 수 없어요.';
    if (job.status === 'interrupted') {
        return job.via === 'local'
            ? '생성 도중 페이지가 새로고침되었거나 닫혀서 멈췄어요.'
            : '생성 도중 SillyTavern 서버가 꺼지거나 재시작돼서 멈췄어요.';
    }
    const known = {
        'bgr:stalled': '답장이 오다가 한참 동안 멈춰서 중단했어요.',
        'bgr:no-answer': 'AI 서버가 오랫동안 아무 응답도 하지 않아서 중단했어요.',
        'bgr:not-sent': '연결 문제로 요청이 서버에 전달되지 못했어요. 다시 보내 주세요.',
    };
    if (known[job.error]) return known[job.error];
    let text = parsed?.error || job.error || '';
    if (/^upstream aborted$|^stream error$|ECONNRESET|socket hang up/i.test(text)) text = '서버와 AI API 사이의 연결이 끊겼어요.';
    try {
        const data = JSON.parse(text);
        text = data?.error?.message || data?.message || text;
    } catch { /* not JSON */ }
    text = String(text || '').trim();
    if (!text) {
        if (job.status === 'interrupted') text = '생성 도중 연결이 끊겼어요.';
        else if (job.status === 'aborted') text = '중지됨';
        else text = '빈 응답';
    }
    return text.length > 300 ? text.slice(0, 300) + '…' : text;
}

function speakerName(job) {
    return job.meta.speaker?.name || job.meta.chatName || '캐릭터';
}

async function applyFinished(job) {
    if (!getJob(job.id)) return;
    const key = job.meta.chat;
    if (!isChatReady(key)) return;
    // Adding or removing messages would shift the message SillyTavern is writing right now.
    if (isGenerating() && !findMarker(job.id)) return;
    if (!(await claimJob(job))) return;

    // Written before, but the save could not be confirmed (or the page was closed just then).
    if (isStamped(job.id)) {
        await finishJob(job, await saveVerified(key));
        return;
    }

    let raw;
    try {
        raw = await readRaw(job);
    } catch (error) {
        warn('could not read reply', job.id, error);
        return; // try again on the next poll
    }
    if (!isChatReady(key) || !getJob(job.id)) return;

    const parsed = parseRaw(job.meta, raw, { partial: false });
    const result = asUser(job, () => processResult(job, parsed));
    const hasText = job.meta.type === 'continue' ? !!result.text : !!result.text.trim();
    let loc = findMarker(job.id);

    if (!hasText) {
        if (loc && isGenerating()) return; // removing the placeholder has to wait
        presentMarkers.delete(job.id);
        if (loc) await discardPlaceholder(job, loc);
        if (!(job.status === 'aborted' && job.local?.stoppedByUser)) {
            toastr.error(errorMessage(job, parsed), `${speakerName(job)} 답장 생성 실패`, { timeOut: 10000 });
        }
        await removeJob(job);
        return;
    }

    let besideOther = false;
    if (!loc) {
        if (alreadyInChat(job, result.text)) {
            log('reply already in chat, skipping', job.id);
            await finishJob(job, await saveVerified(key));
            return;
        }
        if (isGenerating()) return;
        const before = chat.length;
        besideOther = hasOtherReply(job);
        loc = placeJob(job, result.text);
        besideOther &&= !!loc && chat.length === before && Number(chat[loc.index].swipe_id ?? 0) !== loc.swipe;
        if (!loc) {
            await keepUnplaced(job, result.text);
            return;
        }
        if (job.local.unplaced) {
            job.local.unplaced = false;
            patchJob(job, { unplaced: false });
        }
    }

    const placed = await fillJob(job, loc, result);
    presentMarkers.delete(job.id);
    log('applied', job.id, placed);

    if (job.status === 'aborted' && job.local?.stoppedByUser) {
        // stopped on purpose: keep what was written, no warning
    } else if (job.status !== 'done') {
        toastr.warning(`답장 일부만 받았어요. (${errorMessage(job, parsed)})`, `${speakerName(job)}의 답장`, { timeOut: 8000 });
    }
    if (besideOther) {
        toastr.info('그 자리에 이미 다른 답장이 있어서, 늦게 온 답장은 스와이프로 추가했어요. 옆으로 넘기면 볼 수 있어요.', `${speakerName(job)}의 답장`, { timeOut: 10000 });
    }

    if (placed && pendingScroll && pendingScroll.key === chatKeyString(key) && Date.now() < pendingScroll.until) {
        scrollToMessage(placed.index);
    }
    await finishJob(job, !!placed?.saved);
}

/** The stored copy may only go once the chat file has the reply. */
async function finishJob(job, saved) {
    if (saved) {
        await removeJob(job);
        return;
    }
    job.retryAt = Date.now() + 15000;
    if (!job.warnedSave) {
        job.warnedSave = true;
        toastr.warning('채팅 저장이 확인되지 않아서 답장을 따로 보관하고 있어요. 연결이 돌아오면 자동으로 다시 저장해요.', `${speakerName(job)}의 답장`, { timeOut: 8000 });
    }
}

async function keepUnplaced(job, text) {
    const first = !job.local.unplaced;
    job.triedSerial = loadSerial();
    job.local.unplaced = 2;
    job.local.text = text;
    if (!first) return;
    await patchJob(job, { unplaced: 2, text });
    emitChange();
    toastr.warning('답장이 들어갈 자리를 찾지 못했어요 (직전 메시지가 삭제된 것 같아요). <b>여기를 누르면 채팅 맨 끝에 추가해요.</b> 확장 설정의 보관함에도 있어요.', `${escapeHtml(speakerName(job))}의 답장`, {
        timeOut: 0,
        extendedTimeOut: 0,
        escapeHtml: false,
        onclick: () => appendKept(job),
    });
}

/** Adds a kept reply to the end of its chat (toast, or the button in the settings panel). */
export async function appendKept(job) {
    if (!getJob(job.id)) return;
    const key = job.meta.chat;
    if (!isChatReady(key) && !(await openChat(key))) return;
    if (isGenerating()) {
        toastr.info('지금 생성 중인 답장이 끝난 뒤에 추가할 수 있어요.', '백그라운드 답장');
        return;
    }
    await exclusive(async () => {
        if (!getJob(job.id) || !isChatReady(key)) return;
        const saved = isStamped(job.id) ? await saveVerified(key) : await appendReply(job, job.local?.text ?? '');
        if (saved) {
            await removeJob(job);
            toastr.success('채팅 끝에 추가했어요');
        } else {
            toastr.error('채팅을 저장하지 못했어요. 답장은 보관함에 그대로 있어요.');
        }
    });
}

// ---------------------------------------------------------------------------
// Live preview

function scheduleLive(job) {
    if (!job) return;
    if (isPipeline(job)) {
        if (!isChatReady(job.meta.chat) || (!hasWaiter(job) && (!ownedHere(job) || isFinished(job)))) return;
    } else if (job.attached || isFinished(job) || !isDetachedForUs(job) || !isChatReady(job.meta.chat)) {
        return;
    }
    if (liveTimers.has(job.id)) return;
    const wait = Math.max(0, 900 - (Date.now() - (lastLive.get(job.id) || 0)));
    liveTimers.set(job.id, setTimeout(() => {
        liveTimers.delete(job.id);
        if (job.handling || !getJob(job.id)) return;
        job.handling = exclusive(() => liveTick(job)).finally(() => {
            job.handling = null;
            if (isFinished(job)) route(job);
        });
    }, wait));
}

async function liveTick(job) {
    lastLive.set(job.id, Date.now());
    if (isPipeline(job)) {
        if (!isChatReady(job.meta.chat) || !getJob(job.id)) return;
        if (hasWaiter(job) && pipelineReady(job)) return; // being handed back
        const text = getSettings().livePreview === false ? '' : await liveText(job);
        if (!isChatReady(job.meta.chat) || !getJob(job.id)) return;
        renderCard(job, text, stopJob);
        return;
    }
    if (!isChatReady(job.meta.chat) || isFinished(job) || job.local?.dropped || !hasFreshCopy(job)) return;
    let text = '';
    try {
        const raw = await readRaw(job);
        text = parseRaw(job.meta, raw, { partial: true }).text;
    } catch { /* ignore */ }
    if (!isChatReady(job.meta.chat) || isFinished(job) || !getJob(job.id)) return;
    let loc = findMarker(job.id);
    if (!loc) {
        if (isGenerating() || isStamped(job.id)) return;
        loc = placeJob(job, text);
        if (!loc) return;
        presentMarkers.add(job.id);
        await saveVerified(job.meta.chat, 10000);
        patchJob(job, { placed: true });
    }
    presentMarkers.add(job.id);
    if (getSettings().livePreview === false) text = '';
    const current = findMarker(job.id);
    if (current) showLive(job, current, text, stopJob);
}

export async function stopJob(job) {
    if (isPipeline(job)) {
        await stopPipeline(job);
        poll();
        return;
    }
    job.local.stoppedByUser = true;
    await patchJob(job, { stoppedByUser: true });
    await abortJob(job);
    poll();
}

// ---------------------------------------------------------------------------
// Opening chats from the dock

export async function openFromDock(key) {
    pendingScroll = { key: chatKeyString(key), until: Date.now() + 8000 };
    const ok = await openChat(key);
    if (!ok) return;
    await delay(120);
    for (const job of allJobs()) route(job);
    // running or already applied: scroll to where it is
    for (const job of allJobs()) {
        if (chatKeyString(job.meta.chat) !== pendingScroll.key) continue;
        const loc = findMarker(job.id);
        if (loc) {
            scrollToMessage(loc.index);
            break;
        }
    }
}

export async function dismiss(jobs) {
    for (const job of jobs) {
        job.local.dismissed = true;
        patchJob(job, { dismissed: true });
    }
    emitChange();
}

// ---------------------------------------------------------------------------
// Polling

let pollTimer = null;
let polling = false;
let pollAgain = false;

export function poll() {
    if (polling) {
        pollAgain = true;
        return;
    }
    clearTimeout(pollTimer);
    pollLoop();
}

/** An old plugin (1.0) has no time limit of its own: end replies that get no data any more. */
function stopStalled() {
    if (document.hidden || !/^1\.0\./.test(backend.plugin?.version ?? '')) return;
    for (const job of allJobs()) {
        if (job.via !== 'plugin' || isFinished(job) || !job.seenOnServer || job.stallStopped) continue;
        if (Date.now() - job.progressAt < (job.bytes > 0 ? 180000 : firstByteLimit())) continue;
        log('no data, giving up', job.id);
        job.stallStopped = true;
        abortJob(job);
    }
}

async function pollLoop() {
    if (polling) return;
    polling = true;
    try {
        if (backend.mode === 'plugin') {
            await refreshFromServer();
            stopStalled();
        } else {
            await recheckBackend();
        }
        await refreshStoredJobs();

        if (getActiveJob()) {
            if (!isGenerating()) idleTicks++;
            else idleTicks = 0;
            if (idleTicks >= 3) {
                idleTicks = 0;
                settleActive(false);
            }
        }

        for (const job of allJobs()) route(job);
        reloadIfWanted();
        removeStaleBadges(id => {
            const job = getJob(id);
            return !!job && !isFinished(job);
        });
    } catch (error) {
        warn('poll failed', error);
    } finally {
        polling = false;
    }
    const jobs = allJobs();
    const busy = jobs.some(job => !isFinished(job)) || !!getActiveJob() || hasAnyWaiter();
    const waiting = jobs.some(job => isNotifiable(job));
    const wait = pollAgain || (busy && backend.pollFailures > 0 && backend.pollFailures < 6) ? 50 : busy ? 1500 : waiting ? 3000 : (document.hidden ? 20000 : 7000);
    pollAgain = false;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollLoop, wait);
}
