// Settings drawer in the Extensions panel.

import { extensionTypes } from '../../../../extensions.js';
import { getCurrentUserHandle } from '../../../../user.js';
import {
    backend, detectBackend, readRaw, recheckBackend, refreshPluginInfo, removeJob, abortJob, updatePlugin,
} from './backend.js';
import { parseRaw } from './parse.js';
import { allJobs, isFinished, onJobsChanged } from './jobs.js';
import { chatKeyString } from './apply.js';
import { appendKept, askAgain, errorMessage, openFromDock, poll, stopJob } from './controller.js';
import { isGenOverrideInstalled } from './capture.js';
import { hasWaiter, stopPipeline } from './pipeline.js';
import { EXT_NAME, PLUGIN_VERSION_BUNDLED, escapeHtml, plainPreview } from './utils.js';

let getSettings = () => ({});
let saveSettings = () => { };
let root = null;

function folderName() {
    const match = /\/third-party\/([^/]+)\//.exec(import.meta.url);
    return match ? decodeURIComponent(match[1]) : EXT_NAME;
}

function installPaths() {
    const folder = folderName();
    const type = extensionTypes?.[`third-party/${folder}`];
    const handle = (() => { try { return getCurrentUserHandle(); } catch { return 'default-user'; } })();
    const rel = type === 'global'
        ? `public/scripts/extensions/third-party/${folder}`
        : `data/${handle}/extensions/${folder}`;
    return {
        folder,
        isGlobal: type === 'global',
        rel,
        source: `${rel}/server-plugin/index.mjs`,
        win: `${rel.replaceAll('/', '\\')}\\install-plugin.bat`,
        cmd: `node "${rel}/installer/install.mjs"`,
    };
}

const STATUS_TEXT = {
    done: '도착',
    running: '생성 중',
    error: '실패',
    aborted: '중지됨',
    interrupted: '중단됨',
};

export function initPanel({ settings, save }) {
    getSettings = settings;
    saveSettings = save;
    const paths = installPaths();

    const html = `
    <div id="bgr-settings" class="bgr-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>백그라운드 답장</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="bgr-status" id="bgr-status"></div>

          <label class="checkbox_label"><input type="checkbox" data-key="enabled"> <span>사용 (생성 중에도 다른 채팅으로 이동 가능)</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="genBackground"> <span>/gen 명령도 백그라운드로 (스트리밍이 켜져 있으면 실시간 미리보기)</span></label>
          <label class="checkbox_label bgr-sub-option"><input type="checkbox" data-key="genFreeInput"> <span>/gen 생성 중에도 메시지·다른 명령 보내기 (결과는 다른 생성이 끝난 뒤 이어서 처리. <code>/gen lock=on</code>이면 예전처럼 잠금)</span></label>
          <div class="bgr-warn bgr-override-note" id="bgr-override-note" hidden>'/gen 스트리밍' 스크립트(JS-Slash-Runner)가 켜져 있어요. 그 스크립트를 거친 /gen은 생성 중 이동할 수 없어요. 이 확장이 /gen 실시간 미리보기와 백그라운드 처리를 대신하니 그 스크립트는 꺼 주세요.</div>
          <label class="checkbox_label"><input type="checkbox" data-key="autoRetry"> <span>서버가 재시작돼서 끊긴 답장은 처음부터 다시 받기 (AI에 요청을 한 번 더 보내요)</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="livePreview"> <span>돌아왔을 때 생성 중인 답장 실시간 표시</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="showRunning"> <span>생성 중인 채팅도 알림 아이콘으로 표시</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="sound"> <span>답장 도착 알림음</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="titleBadge"> <span>탭 제목에 안 읽은 답장 수 표시</span></label>
          <label class="checkbox_label"><input type="checkbox" data-key="browserNotify"> <span>브라우저 알림 (다른 탭을 보고 있을 때)</span></label>
          <div class="bgr-row">
            <span>알림 위치</span>
            <select id="bgr-position" class="text_pole">
              <option value="right">오른쪽 아래</option>
              <option value="left">왼쪽 아래</option>
            </select>
          </div>

          <div class="bgr-row">
            <span>AI가 아무 응답도 없으면 포기하기까지</span>
            <select id="bgr-wait" class="text_pole">
              <option value="3">3분</option>
              <option value="5">5분</option>
              <option value="10">10분</option>
              <option value="20">20분</option>
              <option value="40">40분</option>
            </select>
          </div>

          <div class="bgr-section-title">진행 중 / 대기 중인 답장</div>
          <div id="bgr-jobs" class="bgr-jobs"></div>

          <div class="bgr-section-title">보관함 <small>(넣을 자리를 못 찾은 답장)</small></div>
          <div id="bgr-inbox" class="bgr-jobs"></div>

          <details class="bgr-install" id="bgr-install">
            <summary>서버 플러그인 설치 / 재설치 방법</summary>
            <p>서버 플러그인이 있으면 <b>새로고침, 브라우저 종료, 폰 화면 꺼짐</b> 중에도 답장이 계속 생성돼요.
               없으면 이 탭이 열려 있는 동안만 이어서 받아요 (채팅 이동은 가능).</p>
            <p class="bgr-warn">지금 접속한 기기가 아니라 <b>SillyTavern이 실행되고 있는 컴퓨터</b>에서 해야 해요.</p>
            <div class="bgr-row">
              <span>SillyTavern이 실행되는 곳</span>
              <select id="bgr-host" class="text_pole">
                <option value="win">Windows</option>
                <option value="unix">Mac / Linux / 서버(VPS)</option>
                <option value="termux">안드로이드 (Termux)</option>
                <option value="manual">직접 설치 (명령어 없이)</option>
              </select>
            </div>
            <div data-host="win">
              <p>1. SillyTavern 폴더에서 아래 파일을 찾아 더블클릭하세요.</p>
              <div class="bgr-copy-row"><code id="bgr-path-win">${escapeHtml(paths.win)}</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-win" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>2. SillyTavern 창을 닫고 다시 실행하세요.</p>
            </div>
            <div data-host="unix termux">
              <p>1. 터미널에서 SillyTavern 폴더로 이동하세요. <span data-host="unix">(서버라면 SSH로 접속해서)</span><span data-host="termux">(SillyTavern이 켜져 있으면 Ctrl+C로 먼저 끄세요)</span></p>
              <div class="bgr-copy-row"><code id="bgr-path-cd">cd ~/SillyTavern</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-cd" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>2. 아래 명령을 실행하세요.</p>
              <div class="bgr-copy-row"><code id="bgr-path-cmd">${escapeHtml(paths.cmd)}</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-cmd" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>3. SillyTavern을 재시작하세요.</p>
            </div>
            <div data-host="manual">
              <p>1. SillyTavern 폴더 안의 아래 파일을 복사하세요.</p>
              <div class="bgr-copy-row"><code id="bgr-path-src">${escapeHtml(paths.source)}</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-src" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>2. <code>plugins</code> 폴더 안에 <code>st-bg-reply</code> 폴더를 만들고, 그 안에 붙여 넣으세요. 최종 위치가 아래와 같아야 해요.</p>
              <div class="bgr-copy-row"><code id="bgr-path-dst">plugins/st-bg-reply/index.mjs</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-dst" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>3. SillyTavern 폴더의 <code>config.yaml</code>을 메모장 같은 편집기로 열어, <code>enableServerPlugins: false</code>를 아래처럼 바꾸고 저장하세요.</p>
              <div class="bgr-copy-row"><code id="bgr-path-cfg">enableServerPlugins: true</code><button type="button" class="menu_button bgr-copy" data-target="bgr-path-cfg" title="복사"><i class="fa-solid fa-copy"></i></button></div>
              <p>4. SillyTavern을 재시작하세요.</p>
            </div>
            <p class="bgr-note">재시작한 뒤 이 화면을 열어 두면 연결을 자동으로 확인해요.
              <span data-host="win unix termux">설치 스크립트는 플러그인을 <code>plugins/st-bg-reply</code>에 복사하고 <code>config.yaml</code>의 <code>enableServerPlugins</code>를 켜요 (바꾸기 전에 백업).</span>
              SillyTavern을 업데이트해도 지워지지 않아요. 새로 설치했거나 폴더를 옮겼다면 다시 하면 돼요.</p>
            <div class="bgr-row"><button type="button" class="menu_button" id="bgr-recheck"><i class="fa-solid fa-rotate"></i> 플러그인 다시 확인</button></div>
          </details>
        </div>
      </div>
    </div>`;

    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    container?.insertAdjacentHTML('beforeend', html);
    root = document.getElementById('bgr-settings');
    if (!root) return;

    for (const input of root.querySelectorAll('input[type="checkbox"][data-key]')) {
        const key = input.dataset.key;
        input.checked = !!getSettings()[key];
        input.addEventListener('change', async () => {
            getSettings()[key] = input.checked;
            if (key === 'browserNotify' && input.checked && 'Notification' in window && Notification.permission === 'default') {
                try { await Notification.requestPermission(); } catch { /* ignore */ }
            }
            saveSettings();
            render();
        });
    }
    const position = root.querySelector('#bgr-position');
    position.value = getSettings().position || 'right';
    position.addEventListener('change', () => {
        getSettings().position = position.value;
        saveSettings();
        render();
    });

    const wait = root.querySelector('#bgr-wait');
    wait.value = String(getSettings().waitMinutes || 10);
    wait.addEventListener('change', () => {
        getSettings().waitMinutes = Number(wait.value);
        saveSettings();
    });

    const install = root.querySelector('#bgr-install');
    const host = root.querySelector('#bgr-host');
    const showHost = () => {
        for (const el of install.querySelectorAll('[data-host]')) el.hidden = !el.dataset.host.split(' ').includes(host.value);
    };
    host.addEventListener('change', showHost);
    showHost();
    // Someone is installing or restarting: notice by ourselves when the plugin answers.
    setInterval(async () => {
        if (document.hidden) return;
        if (backend.mode === 'local' && install.open && install.offsetParent) {
            await recheckBackend(true);
            if (backend.mode === 'plugin') {
                toastr.success('서버 플러그인 설치 완료! 이제 새로고침하거나 창을 닫아도 답장이 이어져요.', '백그라운드 답장', { timeOut: 8000 });
                poll();
            }
        } else if (backend.mode === 'plugin' && backend.plugin?.pending) {
            await refreshPluginInfo();
            if (!backend.plugin?.pending && backend.plugin?.version === PLUGIN_VERSION_BUNDLED) {
                toastr.success(`서버 플러그인 업데이트 완료 (v${backend.plugin.version})`, '백그라운드 답장');
            }
        }
    }, 6000);

    root.addEventListener('click', async (event) => {
        const copy = event.target.closest('.bgr-copy');
        if (copy) {
            const text = root.querySelector(`#${copy.dataset.target}`)?.textContent ?? '';
            try {
                await navigator.clipboard.writeText(text);
                toastr.success('복사했어요');
            } catch {
                toastr.info(text);
            }
            return;
        }
        const update = event.target.closest('#bgr-update');
        if (update) {
            if (update.classList.contains('disabled')) return;
            update.classList.add('disabled');
            update.textContent = '업데이트하는 중…';
            try {
                await updatePlugin(paths.folder, paths.isGlobal);
                toastr.success('플러그인 파일을 바꿨어요. SillyTavern을 재시작하면 적용돼요.', '백그라운드 답장', { timeOut: 10000 });
            } catch (error) {
                toastr.error(`업데이트하지 못했어요 (${error?.message || error}). 아래 설치 방법대로 다시 설치해 주세요.`, '백그라운드 답장', { timeOut: 10000 });
                install.open = true;
            }
            render();
            return;
        }
        if (event.target.closest('#bgr-recheck')) {
            await detectBackend();
            poll();
            render();
            toastr.info(backend.mode === 'plugin' ? '서버 플러그인 연결됨' : '서버 플러그인을 찾지 못했어요');
            return;
        }
        const button = event.target.closest('[data-act]');
        if (!button) return;
        const job = allJobs().find(x => x.id === button.dataset.id);
        if (!job) return;
        switch (button.dataset.act) {
            case 'open':
                await openFromDock(job.meta.chat);
                break;
            case 'stop':
                await stopJob(job);
                break;
            case 'delete':
                if (hasWaiter(job)) {
                    // a /gen pipeline is still waiting for this: cancel it when its chat is open again
                    job.discardResult = true;
                    await stopPipeline(job);
                    poll();
                    break;
                }
                if (!isFinished(job)) await abortJob(job);
                await removeJob(job);
                break;
            case 'copy':
                try {
                    await navigator.clipboard.writeText(job.local?.text ?? parseRaw(job.meta, await readRaw(job), { partial: false }).text);
                    toastr.success('복사했어요');
                } catch {
                    toastr.error('복사하지 못했어요');
                }
                break;
            case 'retry':
                if (!(await askAgain(job))) toastr.error('다시 요청하지 못했어요. 잠시 뒤에 다시 눌러 주세요.', '백그라운드 답장');
                break;
            case 'append':
                await appendKept(job);
                break;
        }
    });

    onJobsChanged(render);
    render();
    setInterval(render, 5000); // picks up scripts loaded later (e.g. the /gen override notice)
}

function jobRow(job, inbox) {
    const meta = job.meta;
    let name = meta.chat.kind === 'group' ? `${meta.chatName} · ${meta.speaker?.name ?? ''}` : (meta.speaker?.name ?? meta.chatName);
    if (meta.pipeline) name += ' · /gen';
    const status = inbox ? (job.local?.pipelineOrphan ? '/gen 결과' : '자리 없음') : (STATUS_TEXT[job.status] ?? job.status);
    const time = new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const preview = inbox ? plainPreview(job.local?.text, 120) : (job.preview || '');
    const reason = !inbox && ['interrupted', 'error'].includes(job.status) ? errorMessage(job) : '';
    const buttons = [];
    if (job.canRetry && job.status === 'interrupted') {
        buttons.push(`<button type="button" class="menu_button" data-act="retry" data-id="${job.id}" title="처음부터 다시 받기"><i class="fa-solid fa-rotate-right"></i></button>`);
    }
    buttons.push(`<button type="button" class="menu_button" data-act="open" data-id="${job.id}" title="채팅 열기"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>`);
    if (inbox || (isFinished(job) && job.status !== 'error')) {
        buttons.push(`<button type="button" class="menu_button" data-act="copy" data-id="${job.id}" title="텍스트 복사"><i class="fa-solid fa-copy"></i></button>`);
        if (inbox) buttons.push(`<button type="button" class="menu_button" data-act="append" data-id="${job.id}" title="그 채팅 끝에 추가"><i class="fa-solid fa-plus"></i></button>`);
    } else if (!isFinished(job)) {
        buttons.push(`<button type="button" class="menu_button" data-act="stop" data-id="${job.id}" title="생성 중지 (받은 부분까지 넣어요)"><i class="fa-solid fa-stop"></i></button>`);
    }
    buttons.push(`<button type="button" class="menu_button" data-act="delete" data-id="${job.id}" title="버리기"><i class="fa-solid fa-trash-can"></i></button>`);
    return `
      <div class="bgr-job bgr-st-${escapeHtml(job.status)}">
        <div class="bgr-job-main">
          <div class="bgr-job-line"><b>${escapeHtml(name)}</b><span class="bgr-chip">${escapeHtml(status)}</span><small>${escapeHtml(time)}</small></div>
          ${reason ? `<div class="bgr-job-reason">${escapeHtml(reason)}</div>` : ''}
          ${preview ? `<div class="bgr-job-preview">${escapeHtml(preview)}</div>` : ''}
        </div>
        <div class="bgr-job-buttons">${buttons.join('')}</div>
      </div>`;
}

function updateNotice() {
    const plugin = backend.plugin;
    if (plugin.pending) return `<div class="bgr-warn">플러그인 v${escapeHtml(plugin.pending)} 준비됨 — <b>SillyTavern을 재시작하면 적용돼요.</b></div>`;
    const text = `플러그인 업데이트가 있어요 (v${escapeHtml(plugin.version)} → v${PLUGIN_VERSION_BUNDLED}).`;
    if (plugin.canUpdate) return `<div class="bgr-warn">${text}<div class="bgr-row"><button type="button" class="menu_button" id="bgr-update"><i class="fa-solid fa-download"></i> 플러그인 업데이트</button></div></div>`;
    if (/^1\.[01]\./.test(plugin.version)) return `<div class="bgr-warn">${text} 아래 설치 방법대로 한 번만 다시 설치하고 SillyTavern을 재시작해 주세요. 다음부터는 버튼으로 업데이트할 수 있어요.</div>`;
    return `<div class="bgr-warn">${text} 관리자 계정에서 업데이트할 수 있어요.</div>`;
}

function render() {
    if (!root) return;
    const note = root.querySelector('#bgr-override-note');
    if (note) note.hidden = !(isGenOverrideInstalled() && getSettings().genBackground !== false);
    const status = root.querySelector('#bgr-status');
    if (backend.mode === 'plugin') {
        const outdated = backend.plugin && backend.plugin.version !== PLUGIN_VERSION_BUNDLED;
        status.className = 'bgr-status bgr-ok';
        status.innerHTML = `<i class="fa-solid fa-circle-check"></i> 서버 플러그인 연결됨 (v${escapeHtml(backend.plugin?.version ?? '?')}) — 새로고침/창 닫기에도 답장이 이어져요.`
            + (outdated ? updateNotice() : '')
            + (backend.pluginError === 'loopback' ? '<div class="bgr-warn">플러그인이 SillyTavern에 내부 연결을 하지 못해 이 탭에서 대신 처리했어요. 콘솔 로그를 확인해 주세요.</div>' : '');
    } else if (backend.mode === 'local') {
        status.className = 'bgr-status bgr-local';
        status.innerHTML = backend.pluginError === 'protocol'
            ? '<i class="fa-solid fa-triangle-exclamation"></i> 서버 플러그인 버전이 맞지 않아요. 아래 설치 스크립트를 다시 실행하고 재시작해 주세요. 지금은 브라우저 모드로 동작해요.'
            : backend.unsure ? '<i class="fa-solid fa-triangle-exclamation"></i> 서버 플러그인에 연결하지 못했어요. 연결되면 자동으로 바뀌어요. 지금은 브라우저 모드로 동작해요.'
            : '<i class="fa-solid fa-circle-info"></i> 브라우저 모드 — 채팅 이동과 동시 생성은 되지만, 새로고침하면 생성 중이던 답장은 받은 부분까지만 남아요. 서버 플러그인을 설치하면 해결돼요.';
    } else {
        status.className = 'bgr-status';
        status.textContent = '확인 중…';
    }

    const jobs = allJobs().filter(job => !job.attached && !job.handledByST && !job.confirming);
    const active = jobs.filter(job => !job.local?.unplaced);
    const inbox = jobs.filter(job => job.local?.unplaced);
    root.querySelector('#bgr-jobs').innerHTML = active.length
        ? active.map(job => jobRow(job, false)).join('')
        : '<div class="bgr-empty">없음</div>';
    root.querySelector('#bgr-inbox').innerHTML = inbox.length
        ? inbox.map(job => jobRow(job, true)).join('')
        : '<div class="bgr-empty">비어 있음</div>';
}

export function renderPanel() {
    render();
}

export function chatLabel(key) {
    return chatKeyString(key);
}
