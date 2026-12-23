// {{user}} for scripts and replies that are finished later.
//
// The commands after a /gen run when the user is back in its chat. By then another persona may be
// active: SillyTavern keeps the persona of the chat you come from, or switches to the one locked to
// this chat only after asking the server. The name used when the request was sent is what belongs there.

import { chat_metadata, name1, setUserName } from '../../../../../script.js';
import { eventSource, event_types } from '../../../../events.js';
import { user_avatar } from '../../../../personas.js';
import { power_user } from '../../../../power-user.js';
import { runEnd } from './scriptrun.js';
import { log } from './utils.js';

/** { name, previous, avatar } while a resumed script uses another name */
let active = null;

export function initPersona() {
    // never carry the name over into another chat
    eventSource.makeFirst(event_types.CHAT_CHANGED, () => restoreUserName());
}

export function currentUserName() {
    return name1;
}

function rename(name) {
    setUserName(name, { toastPersonaNameChange: false });
}

/** SillyTavern is still switching to the persona locked to this chat, and it is the one we need. */
export function isPersonaLoading(job) {
    const wanted = job.meta?.user?.name;
    const locked = chat_metadata?.persona;
    if (!wanted || !locked || locked === user_avatar || power_user.personas?.[locked] !== wanted) return false;
    job.personaSince ??= Date.now();
    return Date.now() - job.personaSince < 8000;
}

/** The rest of the script that is waiting for this /gen sees the name it was started with. */
export function useUserName(job, ctrl) {
    const wanted = job.meta?.user?.name;
    if (!wanted) return;
    restoreUserName();
    if (wanted === name1) return;
    const mine = { name: wanted, previous: name1, avatar: user_avatar };
    active = mine;
    rename(wanted);
    log('script continues as', wanted, 'instead of', mine.previous);
    const end = runEnd(ctrl) ?? new Promise(resolve => setTimeout(resolve, 3000));
    end.catch(() => { }).then(() => { if (active === mine) restoreUserName(); });
}

export function restoreUserName() {
    if (!active) return;
    const { name, previous, avatar } = active;
    active = null;
    // The persona was switched meanwhile: its name is the right one now.
    if (user_avatar !== avatar || name1 !== name) return;
    rename(previous);
}

/** Runs a synchronous function with the name the reply was requested with. */
export function asUser(job, fn) {
    const wanted = job.meta?.user?.name;
    const previous = name1;
    if (!wanted || wanted === previous) return fn();
    rename(wanted);
    try {
        return fn();
    } finally {
        rename(previous);
    }
}
