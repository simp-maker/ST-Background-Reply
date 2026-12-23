// Which chat is open, whether it is completely loaded, and saving it for sure.
//
// While SillyTavern loads a chat, `this_chid` / the chat file name already point to the new chat but
// the `chat` array is still empty (seconds on a slow connection). Anything written in that window ends
// up as message #0 and is wiped when the real messages arrive. So "open" is not enough: every write
// has to check isChatReady().

import * as script from '../../../../../script.js';
import { chat, characters, this_chid, saveChatConditional } from '../../../../../script.js';
import { eventSource, event_types } from '../../../../events.js';
import { selected_group, groups } from '../../../../group-chats.js';
import { delay, warn } from './utils.js';

export function currentChatKey() {
    if (selected_group) {
        const group = groups.find(x => String(x.id) === String(selected_group));
        if (!group) return null;
        return { kind: 'group', groupId: String(group.id), chatId: String(group.chat_id) };
    }
    if (this_chid !== undefined && this_chid !== null && characters[this_chid]) {
        const character = characters[this_chid];
        return { kind: 'char', avatar: character.avatar, chatId: String(character.chat) };
    }
    return null;
}

export function sameChat(a, b) {
    if (!a || !b || a.kind !== b.kind || String(a.chatId) !== String(b.chatId)) return false;
    return a.kind === 'group' ? String(a.groupId) === String(b.groupId) : a.avatar === b.avatar;
}

export function chatKeyString(key) {
    return key ? `${key.kind}|${key.kind === 'group' ? key.groupId : key.avatar}|${key.chatId}` : '';
}

/** The chat is selected (it may still be loading). */
export function isChatOpen(key) {
    return sameChat(currentChatKey(), key);
}

// ---------------------------------------------------------------------------
// Loaded state

const loaded = {
    key: null,      // chat key string of the last completed load (null: none seen yet)
    empty: false,   // that chat has no messages at all
    at: Date.now(), // when it was read from the server
    serial: 0,      // +1 for every completed load
};

export function initChatState() {
    eventSource.makeFirst(event_types.CHAT_CHANGED, () => {
        loaded.key = chatKeyString(currentChatKey());
        loaded.empty = chat.length === 0;
        loaded.at = Date.now();
        loaded.serial++;
    });
    eventSource.on(event_types.MESSAGE_DELETED, () => {
        // every message was deleted by hand (while a chat loads this event is not sent)
        if (chat.length === 0 && loaded.key === chatKeyString(currentChatKey())) loaded.empty = true;
    });
}

export function loadSerial() {
    return loaded.serial;
}

export function loadedAt() {
    return loaded.at;
}

/** The chat is open AND its messages are loaded and displayed: it may be written to. */
export function isChatReady(key) {
    if (!isChatOpen(key)) return false;
    if (loaded.key !== null && loaded.key !== chatKeyString(key)) return false;
    if (chat.length === 0) return loaded.key !== null && loaded.empty;
    return !!document.querySelector('#chat .mes');
}

export function isChatSavingNow() {
    try { return !!script.isChatSaving; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Saving

/**
 * Chat saves seen through fetch. `seq`: number of the last save request that was started,
 * `okSeq`: number of the last one the server confirmed.
 */
export const saveState = { seq: 0, pending: 0, okSeq: 0 };

export async function trackSave(send) {
    const seq = ++saveState.seq;
    saveState.pending++;
    try {
        const response = await send();
        if (response?.ok) saveState.okSeq = Math.max(saveState.okSeq, seq);
        return response;
    } finally {
        saveState.pending--;
    }
}

/**
 * Saves the open chat and waits until the server confirmed it. SillyTavern's own save gives up
 * silently when another save takes too long or the connection fails.
 * @returns {Promise<boolean>} false: not saved (chat left meanwhile, server not reachable, …)
 */
export async function saveVerified(key, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let unseen = 0;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
        if (attempt) await delay(Math.min(1000 * attempt, 4000));
        while (isChatSavingNow() && Date.now() < deadline) await delay(60);
        if (!isChatReady(key)) return false;
        const before = saveState.seq;
        await saveChatConditional();
        if (saveState.okSeq > before) return true;
        // Another extension may save chats in a way we can't see. Don't loop on that.
        if (saveState.seq === before && !isChatSavingNow() && ++unseen >= 3) break;
    }
    warn('chat save could not be confirmed', chatKeyString(key));
    return false;
}
