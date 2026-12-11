// Processo principal Electron do Assistente Idle: 1 janela, 1 bandeja, 4 contas isoladas + navegador embutido por conta.
import { app, BrowserWindow, ipcMain, Menu, nativeImage, net, Notification, powerSaveBlocker, safeStorage, session, shell, Tray } from 'electron';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startGuiServer } from '../headless/gui-server.mjs';
import { createMobileSyncServer, exportSyncBundle, importSyncBundle } from '../headless/mobile-sync.mjs';
import { loadRelayConfig, requestPasswordReset } from '../headless/relay-link.mjs';
import { prepareDataRoot } from '../headless/data-dir.mjs';
import { createPerfSampler } from './perf-meter.mjs';
import { shipSnapshots } from './snapshot-delta.mjs';
import { createJornadaPilot, createJornadaStorage, JORNADA_POLL_MS } from './jornada-link.mjs';
import { ensureHuntExtension } from '../headless/hunt-ext-install.mjs';
import { createHeadlessHuntGuideEvaluator, findHuntExtensionDir } from '../headless/hunt-guide.mjs';
import { loadAppIconBuffer } from '../desktop/build-exe.mjs';
import { pickNewAvisos, readSeenAvisos, runAvisosStream, saveSeenAvisos } from '../desktop/avisos.mjs';
import { checkMainAhead,discardStagedMain, isMainSyncEnabled, markMainApplyAttempt, readMainSyncState, setMainSyncEnabled, stageMainCommit, stagedMainReady } from '../desktop/main-sync.mjs';
import { ACCOUNT_IDS, forgetNick, registerNick } from '../headless/account-limit.mjs';
import { createNotifier, loadAlertConfig } from '../headless/notifier.mjs';
import { createCredentialVault } from './credential-vault.mjs';
import { applyGitUpdate, checkGitUpdate, isGitAutoUpdateEnabled, isGitCheckout, setGitAutoUpdateEnabled } from '../desktop/git-update.mjs';
import { resolveEntitlements } from './entitlements.mjs';
import { isLivesDisabled } from '../modules/live-rewards.js';
import {
    AUTO_UPDATES_DISABLED,
    checkForUpdate,
    compareSemver,
    downloadAndStageUpdate,
    launchApplyUpdateScript,
    readInstalledBuild,
    readInstalledVersion,
    sameCommit,
} from '../desktop/updater.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
// Dados de execução (sessões, cookies, perfis) ficam fora da pasta do app: ela costuma estar no
// Desktop/OneDrive e o que fica nela sobe para a nuvem. Migra o que já existir na pasta antiga.
const { dataRoot: DATA_ROOT } = prepareDataRoot({ legacyRoot: ROOT, log: (msg) => console.log(msg) });
const GAME_ORIGIN = 'https://pokeidle.io';

app.setName('Assistente Idle');
app.setAppUserModelId('com.assistenteidle.app');
app.setPath('userData', join(DATA_ROOT, '.pokebot-hub-data'));
app.commandLine.appendSwitch('disk-cache-size', String(256 * 1024 * 1024));
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaRouter');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
    app.quit();
    process.exit(0);
}

let mainWindow = null;
let jornadaPilot = null;
let jornadaTimer = null;
let tray = null;
let awakeId = null;
let minToTray = true;
let isQuitting = false;
let lastTraySignature = '';

const installedVersion = readInstalledVersion(ROOT);
let latestReleaseInfo = null;
let updateCheckTimer = null;
let updateBootTimer = null;
let updateBusy = false;
let updateState = {
    status: 'idle', // idle | checking | up-to-date | available | downloading | extracting | applying | error
    currentVersion: installedVersion,
    latestVersion: installedVersion,
    tagName: `v${installedVersion}`,
    releaseName: `Assistente Idle v${installedVersion}`,
    releaseNotes: '',
    releaseUrl: 'https://github.com/asroche/pokeidle-bot/releases/latest',
    hasUpdate: false,
    isGitRepo: existsSync(join(ROOT, '.git')),
    assetName: '',
    assetSize: 0,
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    checkedAt: 0,
    error: null,
    justUpdatedFrom: '', // preenchido no boot quando a atualizacao anterior foi aplicada
    justUpdatedChannel: '', // 'main' quando o boot aplicou commits do main
    mainSyncEnabled: isMainSyncEnabled(ROOT), // "Sincronizar tudo": a pessoa liga no painel; padrão desligado (main não tem assinatura)
    mainReady: null, // commit do main baixado e pronto: { sha, aheadBy, lastMessage, version }
    mainBlocked: '', // motivo de o main esperar a Release (ex.: dependência nova)
    failedTarget: '', // versao que o ultimo update tentou aplicar e nao conseguiu
    logPath: join(tmpdir(), 'assistente-idle-last-update.log'),
    // Atualização pelo git (clone do repositório): confere o main do GitHub e aplica com fast-forward.
    gitChannel: isGitCheckout(ROOT),
    gitAuto: isGitAutoUpdateEnabled(ROOT),
    gitBehind: 0,
};

// Marcador gravado antes de fechar para atualizar; no boot seguinte confirma se a
// versao mudou de verdade (antes o update podia "terminar" sem trocar nada).
const UPDATE_MARKER_PATH = join(ROOT, '.pokebot-update-pending.json');
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
let lastNativeUpdateNotice = '';

function verifyPendingUpdateMarker() {
    if (!existsSync(UPDATE_MARKER_PATH)) return;
    let marker = null;
    try {
        marker = JSON.parse(readFileSync(UPDATE_MARKER_PATH, 'utf8'));
    } catch {
        marker = null;
    }
    try { rmSync(UPDATE_MARKER_PATH, { force: true }); } catch { /* ignore */ }
    const target = String(marker?.to || '').trim();
    if (!target) return;
    // Marcador velho (mais de 1 dia) nao diz nada sobre este boot
    if (Date.now() - Number(marker?.at || 0) > 24 * 3600 * 1000) return;
    const targetCommit = String(marker?.toCommit || '');
    const commitOk = !targetCommit || sameCommit(readInstalledBuild(ROOT).commit, targetCommit);
    if (compareSemver(installedVersion, target) >= 0 && commitOk) {
        updateState.justUpdatedFrom = String(marker?.from || '');
        updateState.justUpdatedChannel = String(marker?.channel || '');
    } else {
        updateState.failedTarget = target;
        updateState.status = 'error';
        updateState.error = `A atualização para v${target} não foi aplicada. Tente de novo; se repetir, baixe o ZIP da Release e extraia por cima da pasta.`;
    }
}
verifyPendingUpdateMarker();

function broadcastUpdateState() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('hub:update-state', updateState);
    }
    refreshTrayMenu();
}

// Aviso nativo do Windows (aparece mesmo com o Hub minimizado na bandeja)
function notifyUpdateAvailable(version, key = version, rebuild = false) {
    if (!version || key === lastNativeUpdateNotice) return;
    lastNativeUpdateNotice = key;
    try {
        if (!Notification.isSupported()) return;
        const icon = getAppIcon();
        const n = new Notification({
            title: rebuild ? `Correção do Assistente Idle v${version} disponível` : `Assistente Idle v${version} disponível`,
            body: 'Clique para abrir e atualizar. Suas contas e sessões ficam preservadas.',
            ...(icon ? { icon } : {}),
        });
        n.on('click', () => {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:update-open');
        });
        n.show();
    } catch {
        // notificacao e opcional
    }
}

// Aviso nativo extra do updater (uma vez por chave; fica quieto se o Hub já está em foco)
const nativeNoticeKeys = new Set();
function notifyUpdateEvent(key, title, body) {
    if (nativeNoticeKeys.has(key)) return;
    nativeNoticeKeys.add(key);
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) return;
    try {
        if (!Notification.isSupported()) return;
        const icon = getAppIcon();
        const n = new Notification({ title, body, ...(icon ? { icon } : {}) });
        n.on('click', () => {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:update-open');
        });
        n.show();
    } catch {
        // notificacao e opcional
    }
}

function patchUpdateState(patch) {
    updateState = { ...updateState, ...patch };
    broadcastUpdateState();
    return updateState;
}

/** Alguma conta está com você no controle (aí a atualização automática espera). */
function anyAccountManual() {
    for (const entry of servers.values()) {
        try {
            if (entry.instance?.controller?.getSnapshot?.({ lite: true })?.assistant?.manual?.active) return true;
        } catch { /* ignora */ }
    }
    return false;
}

async function runGitCheck() {
    if (updateBusy) return updateState;
    updateBusy = true;
    patchUpdateState({ status: 'checking', error: null });
    try {
        const res = await checkGitUpdate({ rootDir: ROOT });
        if (!res.ok) return patchUpdateState({ status: 'error', checkedAt: Date.now(), error: res.error || 'Falha ao conferir o GitHub.' });
        const has = res.behind > 0;
        const st = patchUpdateState({
            status: has ? 'available' : 'up-to-date',
            hasUpdate: has,
            gitBehind: res.behind,
            latestVersion: installedVersion,
            updateId: res.remote || installedVersion,
            releaseName: res.lastMessage || '',
            releaseNotes: res.lastMessage || '',
            assetName: '',
            checkedAt: Date.now(),
            error: res.dirty && has ? 'Há arquivos mudados nesta pasta: atualize pelo git manualmente.' : null,
        });
        if (has) notifyUpdateEvent(`git-${res.remote}`, 'Atualização disponível', `${res.behind} mudança${res.behind > 1 ? 's' : ''} no GitHub${res.lastMessage ? `: ${res.lastMessage}` : ''}.`);
        return st;
    } finally {
        updateBusy = false;
    }
}

async function runGitInstall({ auto = false } = {}) {
    if (updateBusy) return { ok: false, error: 'Atualização já está em andamento.' };
    updateBusy = true;
    patchUpdateState({ status: 'applying', percent: 100, error: null });
    try {
        const res = await applyGitUpdate({ rootDir: ROOT });
        if (!res.ok) {
            patchUpdateState({ status: 'error', error: res.error });
            if (!auto) notifyUpdateEvent(`git-fail-${Date.now()}`, 'Atualização não aplicada', res.error || '');
            return { ok: false, error: res.error };
        }
        if (res.upToDate) {
            patchUpdateState({ status: 'up-to-date', hasUpdate: false, gitBehind: 0 });
            return { ok: true, version: installedVersion };
        }
        try {
            writeFileSync(UPDATE_MARKER_PATH, JSON.stringify({ from: installedVersion, to: installedVersion, channel: 'main', at: Date.now() }), 'utf8');
        } catch { /* sem marcador segue igual */ }
        setTimeout(() => {
            app.relaunch();
            isQuitting = true;
            app.quit();
        }, 400);
        return { ok: true, version: installedVersion };
    } finally {
        updateBusy = false;
    }
}

/** Com "Atualizar sozinho" ligado, aplica o que tiver no GitHub (esperando se você estiver jogando). */
async function runGitAutoCycle() {
    if (!updateState.gitChannel || !updateState.gitAuto) return;
    const st = await runGitCheck();
    if (st?.hasUpdate && !st.error && !anyAccountManual()) await runGitInstall({ auto: true });
}

async function runUpdateCheck() {
    if (AUTO_UPDATES_DISABLED) {
        if (updateState.gitChannel) return runGitCheck();
        return patchUpdateState({
            status: 'up-to-date', hasUpdate: false, checkedAt: Date.now(),
            error: null,
        });
    }
    if (updateBusy) return updateState;
    updateBusy = true;
    patchUpdateState({ status: 'checking', error: null });
    try {
        const res = await checkForUpdate({ rootDir: ROOT, currentVersion: installedVersion });
        if (!res.ok) {
            return patchUpdateState({
                status: 'error',
                checkedAt: Date.now(),
                error: res.error || 'Falha ao verificar atualizacao.',
            });
        }
        latestReleaseInfo = res;
        if (res.hasUpdate && !res.isGitRepo) notifyUpdateAvailable(res.latestVersion, res.updateId || res.latestVersion, Boolean(res.rebuild));
        return patchUpdateState({
            status: res.hasUpdate ? 'available' : 'up-to-date',
            currentVersion: res.currentVersion,
            latestVersion: res.latestVersion,
            tagName: res.tagName,
            releaseName: res.releaseName,
            releaseNotes: res.releaseNotes,
            releaseUrl: res.releaseUrl,
            hasUpdate: res.hasUpdate,
            rebuild: Boolean(res.rebuild),
            updateId: res.updateId || res.latestVersion,
            isGitRepo: res.isGitRepo,
            assetName: res.asset?.name || '',
            assetSize: Number(res.asset?.size || 0),
            percent: 0,
            downloadedBytes: 0,
            totalBytes: Number(res.asset?.size || 0),
            checkedAt: Date.now(),
            error: null,
        });
    } finally {
        updateBusy = false;
    }
}

// ===== Sincronização com o main =====
const MAIN_SYNC_INTERVAL_MS = 10 * 60 * 1000;
let mainSyncTimer = null;

// ===== Avisos em tempo real (servidor do dono, endereço em avisos-servidor.json no main) =====
let avisosAbort = null;
function deliverAviso(raw) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const dataDir = app.getPath('userData');
    const seen = readSeenAvisos(dataDir);
    const [a] = pickNewAvisos([raw], { version: installedVersion, seen });
    if (!a) return;
    seen.add(a.id);
    saveSeenAvisos(dataDir, seen);
    mainWindow.webContents.send('hub:aviso', a);
    if (mainWindow.isVisible() && mainWindow.isFocused()) return;
    try {
        if (!Notification.isSupported()) return;
        const icon = getAppIcon();
        const n = new Notification({ title: a.title, body: a.text, ...(icon ? { icon } : {}) });
        n.on('click', () => {
            showMainWindow();
            if (a.link) void shell.openExternal(a.link);
        });
        n.show();
    } catch { /* notificação é opcional */ }
}
function startAvisos() {
    if (AUTO_UPDATES_DISABLED) return;
    if (avisosAbort) return;
    avisosAbort = new AbortController();
    void runAvisosStream({ fetchImpl: (u, o) => net.fetch(u, o), signal: avisosAbort.signal, onAviso: deliverAviso });
}
let mainSyncBusy = false;

/** Aplica o commit do main já baixado: fecha o Hub, troca os arquivos e reabre. */
async function applyStagedMain() {
    const st = stagedMainReady(ROOT);
    if (!st) return false;
    markMainApplyAttempt(ROOT);
    try {
        writeFileSync(UPDATE_MARKER_PATH, JSON.stringify({
            from: installedVersion,
            to: st.version || installedVersion,
            toCommit: st.sha,
            channel: 'main',
            at: Date.now(),
        }), 'utf8');
    } catch { /* sem marcador o update segue igual */ }
    patchUpdateState({ status: 'applying', percent: 100 });
    await launchApplyUpdateScript(st.scriptPath);
    setTimeout(() => {
        isQuitting = true;
        app.quit();
    }, 300);
    return true;
}

function mainReadyFromState() {
    const st = stagedMainReady(ROOT);
    return st ? { sha: st.sha, aheadBy: Number(st.aheadBy || 0), lastMessage: st.lastMessage || '', version: st.version || installedVersion } : null;
}

/** Confere o main e, se estiver à frente, baixa em segundo plano; aplica só ao reiniciar. */
async function runMainSync({ signal } = {}) {
    if (AUTO_UPDATES_DISABLED) return null;
    if (mainSyncBusy || updateState.isGitRepo) return null;
    mainSyncBusy = true;
    try {
        const res = await checkMainAhead({ rootDir: ROOT, fetchImpl: (u, o) => net.fetch(u, o) });
        if (!res.ok || !res.ahead) {
            if (res.ok && !res.ahead && res.reason !== 'sem-commit') {
                const old = readMainSyncState(ROOT);
                if (old.sha && !stagedMainReady(ROOT)) discardStagedMain(ROOT);
            }
            patchUpdateState({ mainReady: mainReadyFromState() });
            return null;
        }
        const staged = await stageMainCommit({
            rootDir: ROOT,
            sha: res.headSha,
            aheadBy: res.aheadBy,
            lastMessage: res.lastMessage,
            fetchImpl: (u, o) => net.fetch(u, o),
            signal,
            waitPids: [process.pid],
        });
        patchUpdateState({ mainReady: staged.ok ? mainReadyFromState() : null, mainBlocked: staged.ok ? '' : (staged.reason || '') });
        if (staged.ok && !signal) {
            const ready = mainReadyFromState();
            if (ready) {
                const n = ready.aheadBy;
                notifyUpdateEvent(`main-${ready.sha}`, 'Atualização pronta', `${n > 1 ? `${n} mudanças baixadas` : 'Mudanças baixadas'}. Reinicie o Assistente Idle para aplicar.`);
            }
        }
        return staged.ok ? staged : null;
    } catch {
        return null;
    } finally {
        mainSyncBusy = false;
    }
}

let mainStagedSince = 0;
const RESUME_AFTER_UPDATE_PATH = join(DATA_ROOT, '.pokebot-retomar-apos-atualizar.json');

/** Depois de reiniciar sozinho para atualizar: as contas que estavam farmando voltam a farmar. */
function resumeAccountsAfterAutoUpdate() {
    if (!existsSync(RESUME_AFTER_UPDATE_PATH)) return;
    let saved = null;
    try { saved = JSON.parse(readFileSync(RESUME_AFTER_UPDATE_PATH, 'utf8')); } catch { saved = null; }
    try { rmSync(RESUME_AFTER_UPDATE_PATH, { force: true }); } catch { /* ignore */ }
    if (!saved || Date.now() - Number(saved.at || 0) > 15 * 60_000) return;
    const list = Array.isArray(saved.accounts) ? saved.accounts.map(Number) : [];
    list.forEach((acc, i) => {
        // Uma de cada vez, para não abrir todas as conexões no mesmo segundo.
        const t = setTimeout(() => {
            const ctrl = servers.get(acc)?.instance?.controller;
            const st = ctrl?.getSnapshot?.({ lite: true })?.status;
            if (!ctrl || st === 'connected' || st === 'connecting' || st === 'bridge') return;
            try {
                if (typeof ctrl.reconnect === 'function') ctrl.reconnect();
                else ctrl.start?.();
                console.log(`[atualização] Conta ${acc} voltou a farmar depois de atualizar.`);
            } catch { /* a pessoa pode iniciar pelo app */ }
        }, 8000 + i * 4000);
        t.unref?.();
    });
}
/**
 * Atualização sem ir ao PC: confere o main de tempos em tempos e, com a mudança baixada, reinicia
 * sozinho para aplicar quando é seguro: nenhuma conta com você no controle e ninguém mexendo na
 * janela agora (ou a mudança já espera há mais de 30 min). As contas voltam a farmar ao abrir.
 */
async function runMainAutoCycle() {
    await runMainSync();
    if (AUTO_UPDATES_DISABLED || updateState.isGitRepo || updateBusy) return;
    if (!stagedMainReady(ROOT)) { mainStagedSince = 0; return; }
    if (!mainStagedSince) mainStagedSince = Date.now();
    if (anyAccountManual()) return;
    const inUse = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused();
    if (inUse && Date.now() - mainStagedSince < 30 * 60_000) return;
    // Guarda quem estava farmando para voltar a farmar sozinho depois de reiniciar.
    try {
        const farming = [];
        for (const [acc, entry] of servers.entries()) {
            const st = entry.instance?.controller?.getSnapshot?.({ lite: true })?.status;
            if (st === 'connected' || st === 'connecting' || st === 'bridge') farming.push(acc);
        }
        writeFileSync(RESUME_AFTER_UPDATE_PATH, JSON.stringify({ at: Date.now(), accounts: farming }), 'utf8');
    } catch { /* sem a lista, as contas abrem como de costume */ }
    console.log('[atualização] Mudanças novas baixadas: reiniciando sozinho para aplicar.');
    notifyUpdateEvent(`main-auto-${Date.now()}`, 'Atualizando sozinho', 'O bot vai reiniciar uns segundos para aplicar as mudanças novas. As contas voltam a farmar sozinhas.');
    await applyStagedMain();
}

/**
 * Antes de abrir: aplica o que já estiver baixado; se não houver, confere o main rapidinho (até 12 s)
 * e aplica na hora. Sem internet ou GitHub lento, abre normal e segue em segundo plano.
 * @returns {Promise<boolean>} true quando o Hub vai fechar para aplicar.
 */
async function bootMainSync() {
    if (updateState.isGitRepo || updateState.failedTarget) return false;
    try {
        if (stagedMainReady(ROOT)) return await applyStagedMain();
        const staged = await runMainSync({ signal: AbortSignal.timeout(12_000) });
        if (staged?.ok) return await applyStagedMain();
    } catch { /* abre normal */ }
    return false;
}

/** Verificar pedido pela pessoa: Releases e, sem Release nova, também o main (baixa o que tiver). */
async function runManualUpdateCheck() {
    const st = await runUpdateCheck();
    if (st?.hasUpdate || st?.isGitRepo) return st;
    const prev = updateState.status;
    patchUpdateState({ status: 'checking' });
    try { await runMainSync(); } finally { patchUpdateState({ status: prev }); }
    return updateState;
}

async function runUpdateInstall() {
    if (AUTO_UPDATES_DISABLED) {
        if (updateState.gitChannel) return runGitInstall();
        return { ok: false, error: 'Para atualizar sozinho, instale o app com "git clone" do seu repositório.' };
    }
    if (updateBusy) return { ok: false, error: 'Atualizacao ja esta em andamento.' };
    // Sem Release nova, mas com o main baixado: reinicia aplicando.
    if (!latestReleaseInfo?.hasUpdate && stagedMainReady(ROOT)) {
        const ok = await applyStagedMain();
        return ok ? { ok: true, version: installedVersion } : { ok: false, error: 'Não consegui aplicar as últimas mudanças.' };
    }
    if (!latestReleaseInfo?.hasUpdate || !latestReleaseInfo?.asset?.downloadUrl) {
        await runUpdateCheck();
    }
    if (!latestReleaseInfo?.hasUpdate) {
        return { ok: false, error: 'Voce ja esta na versao mais recente.' };
    }
    if (!latestReleaseInfo?.asset?.downloadUrl) {
        return { ok: false, error: 'A Release nao possui pacote ZIP para Windows.' };
    }
    if (latestReleaseInfo.isGitRepo) {
        return {
            ok: false,
            error: 'Pasta de desenvolvimento (.git) detectada. Atualize via git pull ou baixe a Release manualmente.',
        };
    }
    updateBusy = true;
    patchUpdateState({ status: 'downloading', percent: 0, downloadedBytes: 0, error: null });
    try {
        const staged = await downloadAndStageUpdate({
            rootDir: ROOT,
            releaseInfo: latestReleaseInfo,
            waitPids: [process.pid],
            onProgress: (p) => {
                if (p.phase === 'downloading') {
                    patchUpdateState({
                        status: 'downloading',
                        percent: p.percent || 0,
                        downloadedBytes: p.downloadedBytes || 0,
                        totalBytes: p.totalBytes || updateState.assetSize || 0,
                    });
                } else if (p.phase === 'extracting') {
                    patchUpdateState({ status: 'extracting', percent: 100 });
                }
            },
        });
        patchUpdateState({ status: 'applying', percent: 100 });
        try {
            writeFileSync(UPDATE_MARKER_PATH, JSON.stringify({
                from: installedVersion,
                to: staged.version,
                toCommit: latestReleaseInfo?.latestCommit || '',
                at: Date.now(),
            }), 'utf8');
        } catch { /* sem marcador o update segue igual */ }
        // Espera o processo do instalador existir (fora da arvore do app) antes de fechar
        await launchApplyUpdateScript(staged.scriptPath);
        setTimeout(() => {
            isQuitting = true;
            app.quit();
        }, 450);
        return { ok: true, version: staged.version };
    } catch (err) {
        const msg = err?.message || String(err);
        patchUpdateState({ status: 'error', error: msg });
        notifyUpdateEvent(`fail-${Date.now()}`, 'Falha ao baixar a atualização', `${msg} Abra o Hub para tentar de novo.`);
        return { ok: false, error: msg };
    } finally {
        updateBusy = false;
    }
}

const sharedHuntGuide = createHeadlessHuntGuideEvaluator({ cwd: DATA_ROOT });
const servers = new Map(); // account (1..4) -> { instance, port, attached: { onFrame, onDetach, bridgeId } | null }
const actionPopups = new Map(); // key -> BrowserWindow (voto ou caixinha +50 embutido leve)
let nextBridgeId = 1;
const pendingHuntQueries = new Map();
let nextHuntQueryId = 1;

let cachedAppIcon = null;

function getAppIcon() {
    if (cachedAppIcon && !cachedAppIcon.isEmpty()) return cachedAppIcon;
    const pngPath = join(ROOT, 'assets', 'assistente-idle-icon.png');
    if (existsSync(pngPath)) {
        const fromPng = nativeImage.createFromPath(pngPath);
        if (!fromPng.isEmpty()) {
            cachedAppIcon = fromPng;
            return cachedAppIcon;
        }
    }
    const icoCandidates = [
        join(ROOT, 'assets', 'assistente-idle.ico'),
        join(ROOT, 'dist', 'assistente-idle.ico'),
        join(ROOT, 'dist', 'pokebot.ico'),
    ];
    for (const icoPath of icoCandidates) {
        if (!existsSync(icoPath)) continue;
        const fromIco = nativeImage.createFromPath(icoPath);
        if (!fromIco.isEmpty()) {
            cachedAppIcon = fromIco;
            return cachedAppIcon;
        }
    }
    const fallbackIco = join(ROOT, 'dist', 'assistente-idle.ico');
    try {
        mkdirSync(dirname(fallbackIco), { recursive: true });
        writeFileSync(fallbackIco, loadAppIconBuffer());
        const fromFile = nativeImage.createFromPath(fallbackIco);
        cachedAppIcon = fromFile.isEmpty() ? null : fromFile;
        return cachedAppIcon;
    } catch {
        return null;
    }
}

// Alertas no Discord/Telegram (configurados em .pokebot-alertas.json na pasta de dados).
const hubNotifier = createNotifier(loadAlertConfig(DATA_ROOT), { log: (msg) => console.log(`[Alertas] ${msg}`) });

async function startAccountServer(account) {
    const basePort = 17889 + account;
    const isPrimary = account === 1;
    const cwd = isPrimary ? DATA_ROOT : resolve(DATA_ROOT, '.pokebot-accounts', String(account));
    const opts = {
        port: basePort,
        host: '127.0.0.1',
        cwd,
        useExistingBrowser: isPrimary,
        enableBrowserProfilePicker: true,
        useEmbeddedBrowser: true,
        isolatedAccount: !isPrimary,
        autoStart: false,
        autoLoginOnMissingSession: false,
        headlessHuntGuide: sharedHuntGuide,
        notifier: hubNotifier,
        alertLabel: `Conta ${account}`,
    };

    let instance;
    try {
        instance = await startGuiServer(opts);
    } catch (err) {
        if (err?.code === 'EADDRINUSE') {
            instance = await startGuiServer({ ...opts, port: 0 });
        } else {
            throw err;
        }
    }

    // Inicia farm headless automaticamente apenas se a conta ja tiver sessao salva valida
    // Um 5o nick diferente nesta pasta de dados nao inicia (limite de 4 contas por pessoa).
    const rawSess = instance.controller.getRawSession();
    if (rawSess?.token && rawSess?.nick) {
        if (registerNick(DATA_ROOT, rawSess.nick).ok) instance.controller.start();
        else console.log(`[Limite] Conta ${account} (${rawSess.nick}) bloqueada: ja ha 4 contas registradas.`);
    }

    const entry = { account, instance, port: instance.port, attached: null };
    servers.set(account, entry);
    return entry;
}

const MOBILE_PREFS_PATH = join(DATA_ROOT, '.pokebot-mobile-prefs.json');
let mobileSyncServer = null;

function readMobileSyncPrefs() {
    try {
        if (!existsSync(MOBILE_PREFS_PATH)) return { enabled: false };
        const parsed = JSON.parse(readFileSync(MOBILE_PREFS_PATH, 'utf8'));
        return { enabled: Boolean(parsed?.enabled) };
    } catch {
        return { enabled: false };
    }
}

function writeMobileSyncPrefs(prefs) {
    try {
        mkdirSync(DATA_ROOT, { recursive: true });
        writeFileSync(MOBILE_PREFS_PATH, JSON.stringify({ enabled: Boolean(prefs?.enabled) }, null, 2), 'utf8');
    } catch {
        // ignore
    }
}

function getControllersMap() {
    const m = new Map();
    for (const acc of ACCOUNT_IDS) {
        const ctrl = servers.get(acc)?.instance?.controller;
        if (ctrl) m.set(acc, ctrl);
    }
    return m;
}

function getMobileAccountsSummary() {
    const out = [];
    for (const acc of ACCOUNT_IDS) {
        const entry = servers.get(acc);
        const ctrl = entry?.instance?.controller;
        const rawSess = ctrl?.getRawSession?.() || null;
        const live = ctrl?.getLiveCredentials?.() || null;
        const snap = ctrl?.getSnapshot?.({ includeHunts: false, advisorLists: false }) || null;
        const snapNick = snap?.trainer?.nick && snap.trainer.nick !== '-' ? snap.trainer.nick : null;
        out.push({
            account: acc,
            nick: rawSess?.nick || snapNick || `Conta ${acc}`,
            hasSession: Boolean(rawSess?.token && rawSess?.nick),
            hasTwitch: Boolean(live?.twitchToken),
            hasKick: Boolean(live?.kickToken),
            status: snap?.status || 'offline',
            embeddedOpen: Boolean(entry?.attached),
        });
    }
    return out;
}

async function releaseAccountsForMobileHandoff(accs = ACCOUNT_IDS, { pauseHeadless = false } = {}) {
    const list = (Array.isArray(accs) && accs.length ? accs : ACCOUNT_IDS).map(Number);
    let hadAttached = false;
    for (const acc of list) {
        const entry = servers.get(acc);
        if (!entry) continue;
        if (entry.attached) {
            hadAttached = true;
            const { onDetach } = entry.attached;
            entry.attached = null;
            try { onDetach(); } catch { /* ignore */ }
        }
        if (pauseHeadless) {
            try { await entry.instance?.controller?.pause?.(); } catch { /* ignore */ }
        }
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('hub:mobile-handoff-paused', { accounts: list });
    }
    if (hadAttached) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    }
    refreshTrayMenu();
}

// O painel local só abre para a rede de casa (0.0.0.0) se a pessoa ligar o modo avançado. Para a conta
// GengarBot (app de qualquer lugar) basta escutar em 127.0.0.1: quem fala com o app é a ligação com o servidor.
let mobileSyncLan = false;

async function startPcMobileSyncServer({ lan = mobileSyncLan } = {}) {
    if (mobileSyncServer && mobileSyncLan === lan) return mobileSyncServer;
    if (mobileSyncServer) await stopPcMobileSyncServer();
    mobileSyncLan = lan;
    const baseOpts = {
        getControllers: getControllersMap,
        role: 'pc',
        host: lan ? '0.0.0.0' : '127.0.0.1',
        port: 17899,
        dataRoot: DATA_ROOT,
        fetchImpl: (u, o) => net.fetch(u, o),
        onBeforeHandoffOut: (accs) => releaseAccountsForMobileHandoff(accs, { pauseHeadless: false }),
        log: (msg) => console.log('[mobile-sync]', msg),
    };
    try {
        mobileSyncServer = await createMobileSyncServer(baseOpts);
    } catch (err) {
        if (err?.code === 'EADDRINUSE') {
            mobileSyncServer = await createMobileSyncServer({ ...baseOpts, port: 0 });
        } else {
            throw err;
        }
    }
    return mobileSyncServer;
}

async function stopPcMobileSyncServer() {
    if (!mobileSyncServer) return;
    const srv = mobileSyncServer;
    mobileSyncServer = null;
    await srv.close();
}

function getMobileSyncState() {
    if (mobileSyncServer && !mobileSyncLan) {
        return { ...offlineMobileSyncState(), relay: mobileSyncServer.relayStatus?.() || null };
    }
    if (mobileSyncServer) {
        const info = mobileSyncServer.getPairingInfo();
        const lanIps = Array.isArray(info.lanUrls)
            ? info.lanUrls.map((u) => {
                try { return new URL(u).hostname; } catch { return ''; }
            }).filter(Boolean)
            : [];
        return {
            running: true,
            host: mobileSyncServer.host || '0.0.0.0',
            lanIps,
            pairUrls: info.pairUrl ? [info.pairUrl] : [],
            clientsCount: 0,
            ...info,
            accountsSummary: getMobileAccountsSummary(),
            relay: mobileSyncServer.relayStatus?.() || null,
        };
    }
    return offlineMobileSyncState();
}

function offlineMobileSyncState() {
    return {
        running: false,
        port: 17899,
        host: '0.0.0.0',
        lanIps: [],
        lanUrl: '',
        lanUrls: [],
        localUrl: '',
        pairUrl: '',
        pin: '',
        pairCode: '',
        pairUrls: [],
        qrSvg: '',
        clientsCount: 0,
        accountsSummary: getMobileAccountsSummary(),
    };
}

let loadedHuntExtDir = null;
async function loadHuntExtensionIntoPartitions(dir = null) {
    const extDir = dir || findHuntExtensionDir({ cwd: DATA_ROOT });
    if (!extDir || extDir === loadedHuntExtDir) return extDir;
    for (const acc of ACCOUNT_IDS) {
        const ses = session.fromPartition(`persist:conta${acc}`);
        const api = ses.extensions || ses;
        try {
            // Troca de versão: tira a antiga antes de carregar a nova (mesmo id).
            const old = (api.getAllExtensions?.() || []).find((e) => e?.path === loadedHuntExtDir || /\/hunt/i.test(e?.name || ''));
            if (old?.id && loadedHuntExtDir) api.removeExtension?.(old.id);
            await api.loadExtension?.(extDir, { allowFileAccess: false });
        } catch {
            // Extensao opcional; o avaliador /hunt headless no Node continua ativo mesmo sem carregar no webview
        }
    }
    loadedHuntExtDir = extDir;
    return extDir;
}

/** Baixa ou atualiza o /hunt da Chrome Web Store e carrega nas contas; repete uma vez por dia. */
async function syncHuntExtension({ force = false } = {}) {
    try {
        const res = await ensureHuntExtension({
            root: DATA_ROOT,
            fetchImpl: (url, opts) => net.fetch(url, opts),
            prodVersion: process.versions.chrome,
            force,
        });
        if (res.dir && res.dir !== loadedHuntExtDir) {
            await loadHuntExtensionIntoPartitions(res.dir);
            console.log(`[hunt] /hunt ${res.version} pronto em ${res.dir}`);
        } else if (res.error && !res.dir) {
            console.warn(`[hunt] não consegui baixar o /hunt: ${res.error}`);
        }
    } catch (err) {
        console.warn('[hunt] falha ao preparar o /hunt:', err?.message || err);
    }
}

const perf = createPerfSampler({
    getMetrics: () => {
        try { return app.getAppMetrics(); } catch { return []; }
    },
    getHubPid: () => {
        try { return mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getOSProcessId() : 0; } catch { return 0; }
    },
});

// Os snapshots das 4 contas são caros e três consumidores pedem em ritmos próprios (Hub 1,25 s,
// alertas 2 s, bandeja 5 s). Quem não precisa do dado do último instante passa `maxAgeMs` e
// reaproveita o que já foi montado; ações do usuário chamam sem argumento e recebem dado fresco.
let snapshotsCache = null;
let snapshotsCacheAt = 0;
let snapshotsCacheScope = '';
function getAllSnapshots({ maxAgeMs = 0, activeAccount = null, settingsAccount = null, liteOnly = false } = {}) {
    const now = Date.now();
    const detailed = new Set([activeAccount, settingsAccount].map(Number).filter((acc) => ACCOUNT_IDS.includes(acc)));
    const scope = liteOnly ? 'lite' : detailed.size ? [...detailed].sort().join(',') : 'all';
    if (
        maxAgeMs > 0
        && snapshotsCache
        && now - snapshotsCacheAt < maxAgeMs
        && (liteOnly || snapshotsCacheScope === 'all' || snapshotsCacheScope === scope)
    ) {
        return snapshotsCache;
    }
    snapshotsCache = perf.measureSnapshots(() => buildAllSnapshots({ detailed, liteOnly }));
    snapshotsCacheAt = Date.now();
    snapshotsCacheScope = scope;
    return snapshotsCache;
}

function buildAllSnapshots({ detailed, liteOnly }) {
    const out = {};
    for (const acc of ACCOUNT_IDS) {
        const entry = servers.get(acc);
        if (!entry) continue;
        const snap = entry.instance.controller.getSnapshot({
            includeHunts: false,
            advisorLists: false,
            includeCatalogs: false,
            lite: liteOnly || (detailed.size > 0 && !detailed.has(acc)),
        });
        out[acc] = {
            ...snap,
            account: acc,
            port: entry.port,
            embeddedActive: Boolean(entry.attached),
        };
    }
    return out;
}

function showMainWindow(focusAccount = null) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (focusAccount && ACCOUNT_IDS.includes(focusAccount)) {
        mainWindow.webContents.send('hub:focus-account', focusAccount);
    }
}

function statusShortLabel(snap) {
    if (!snap) return 'Offline';
    if (snap.embeddedActive && snap.status === 'bridge') return 'Embutido';
    if (snap.status === 'bridge') return 'Acoplado';
    if (snap.status === 'connected') return 'Farmando';
    if (snap.status === 'paused') return 'Pausado';
    if (snap.status === 'standby') return 'Standby';
    if (snap.status === 'connecting') return 'Conectando';
    if (snap.status === 'error') return 'Erro';
    return 'Offline';
}

function fmtTrayNum(n) {
    const v = Number(n || 0);
    const a = Math.abs(v);
    if (a >= 1e6) return `${(v / 1e6).toFixed(1).replace('.', ',')} mi`;
    if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1).replace('.', ',')} mil`;
    return String(Math.round(v));
}

function refreshTrayMenu(snapsArg = null) {
    if (!tray || tray.isDestroyed()) return;
    const snaps = snapsArg || getAllSnapshots({ maxAgeMs: 4_000, liteOnly: true });
    const sigParts = [];
    const tooltipParts = [];
    const accountItems = [];

    for (const acc of ACCOUNT_IDS) {
        const s = snaps[acc];
        const nick = s?.trainer?.nick && s.trainer.nick !== '-'
            ? s.trainer.nick
            : (s?.session?.nick || `Conta ${acc}`);
        const st = statusShortLabel(s);
        const hunt = s?.trainer?.huntName && s.trainer.huntName !== '-' ? ` · ${s.trainer.huntName}` : '';
        const running = s?.status === 'connected' || s?.status === 'bridge';
        const rates = running
            ? `   ${fmtTrayNum(s?.stats?.xpPerHour)} XP/h · ${Number(s?.stats?.netGoldPerHour || 0) >= 0 ? '+' : ''}${fmtTrayNum(s?.stats?.netGoldPerHour)} ouro/h · ${Number(s?.stats?.shiniesCaptured || 0)} shiny`
            : '';
        sigParts.push(`${acc}:${nick}:${st}:${hunt}:${rates}`);
        if (running) {
            tooltipParts.push(`${nick} (${st})`);
        }
        accountItems.push({
            label: `Conta ${acc} · ${nick} [${st}]${hunt}`,
            click: () => showMainWindow(acc),
        });
        if (rates) accountItems.push({ label: rates, enabled: false });
    }

    const updSig = `${updateState.status}:${updateState.latestVersion}:${updateState.hasUpdate}:${miniHudWindow ? 1 : 0}`;
    const sig = `${sigParts.join('|')}||${updSig}`;
    if (sig === lastTraySignature) return;
    lastTraySignature = sig;

    const tooltip = tooltipParts.length > 0
        ? `Assistente Idle: ${tooltipParts.join(' | ')}`
        : 'Assistente Idle (4 contas)';
    tray.setToolTip(tooltip.slice(0, 125));

    const updateTrayItem = updateState.hasUpdate
        ? {
            label: `Atualizar para v${updateState.latestVersion} (nova Release)`,
            click: () => {
                showMainWindow();
                if (!updateState.isGitRepo) void runUpdateInstall();
            },
        }
        : {
            label: `Verificar atualizacoes (v${installedVersion})`,
            click: () => {
                showMainWindow();
                void runManualUpdateCheck();
            },
        };

    const menu = Menu.buildFromTemplate([
        { label: 'Abrir Assistente Idle', click: () => showMainWindow() },
        updateTrayItem,
        { type: 'separator' },
        ...accountItems,
        { type: 'separator' },
        {
            label: 'Mini-HUD sempre visível',
            type: 'checkbox',
            checked: Boolean(miniHudWindow),
            click: () => toggleMiniHud(),
        },
        {
            label: 'Modo Eco (fechar embutidos -> Headless)',
            click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('hub:eco-all-headless');
                }
            },
        },
        {
            label: 'Iniciar todas logadas (Headless)',
            click: () => {
                for (const acc of ACCOUNT_IDS) {
                    const entry = servers.get(acc);
                    if (!entry || entry.attached) continue;
                    if (entry.instance.controller.getRawSession()) {
                        entry.instance.controller.start();
                    }
                }
            },
        },
        {
            label: 'Pausar todas',
            click: () => {
                for (const acc of ACCOUNT_IDS) {
                    servers.get(acc)?.instance?.controller?.pause();
                }
            },
        },
        { type: 'separator' },
        {
            label: 'Sair do Assistente Idle',
            click: () => {
                isQuitting = true;
                app.quit();
            },
        },
    ]);
    tray.setContextMenu(menu);
}

function setupTray() {
    const icon = getAppIcon();
    if (!icon) return;
    try {
        tray = new Tray(icon);
        tray.on('click', () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (mainWindow.isVisible()) mainWindow.hide();
            else showMainWindow();
        });
        tray.on('double-click', () => showMainWindow());
        refreshTrayMenu();
        const timer = setInterval(refreshTrayMenu, 5000);
        timer.unref?.();
    } catch {
        tray = null;
    }
}

const webviewContentsByAcc = new Map();
const webviewAccByWcId = new Map();
const webviewThrottleState = new Map();
let visibleWebviewAccounts = new Set();
let hubWindowVisible = true;

// ------------------------------------------------------------------ Saúde das janelas do jogo
// Depois de muitas horas a página do jogo pode travar, fechar o processo ou crescer na memória. Antes nada
// cuidava disso e a conta ficava parada até alguém reabrir o app. Agora: processo caiu → recarrega; travou
// por mais de 45 s → recarrega; memória acima do limite → recarrega (fora do controle manual). No máximo
// 3 recargas por conta a cada 30 min, para não ficar em loop se o problema for do próprio jogo.
const GAME_WV_MEMORY_LIMIT_MB = Number(process.env.POKEBOT_WEBVIEW_MEMORY_MB) || 1500;
const gameWebviewReloads = new Map(); // conta -> [timestamps]
function reloadGameWebview(acc, contents, why) {
    if (!contents || contents.isDestroyed()) return false;
    const t = Date.now();
    const list = (gameWebviewReloads.get(acc) || []).filter((x) => t - x < 30 * 60_000);
    if (list.length >= 3) return false;
    list.push(t);
    gameWebviewReloads.set(acc, list);
    console.warn(`[jogo] Conta ${acc}: recarregando a janela do jogo (${why}).`);
    try {
        servers.get(acc)?.instance?.controller?.triggerAction?.('log-note', { kind: 'warn', text: `Janela do jogo recarregada sozinha (${why}).` });
    } catch { /* ignore */ }
    setTimeout(() => {
        try { if (!contents.isDestroyed()) contents.reload(); } catch { /* ignore */ }
    }, 1500);
    return true;
}
function watchGameWebview(acc, contents) {
    let hangTimer = null;
    contents.on('render-process-gone', (_ev, details) => {
        if (details?.reason === 'clean-exit') return;
        reloadGameWebview(acc, contents, `processo do jogo caiu: ${details?.reason || 'desconhecido'}`);
    });
    contents.on('unresponsive', () => {
        clearTimeout(hangTimer);
        hangTimer = setTimeout(() => reloadGameWebview(acc, contents, 'travou por mais de 45 s'), 45_000);
    });
    contents.on('responsive', () => {
        clearTimeout(hangTimer);
        hangTimer = null;
    });
    contents.once('destroyed', () => clearTimeout(hangTimer));
}
function checkGameWebviewMemory() {
    let metrics = [];
    try { metrics = app.getAppMetrics(); } catch { return; }
    const byPid = new Map(metrics.map((m) => [m.pid, m]));
    for (const [acc, wc] of webviewContentsByAcc) {
        if (!wc || wc.isDestroyed()) continue;
        let pid = 0;
        try { pid = wc.getOSProcessId(); } catch { continue; }
        const mb = Math.round((byPid.get(pid)?.memory?.workingSetSize || 0) / 1024);
        if (mb < GAME_WV_MEMORY_LIMIT_MB) continue;
        const ctrl = servers.get(acc)?.instance?.controller;
        const manual = ctrl?.getSnapshot?.({ lite: true })?.assistant?.manual?.active;
        if (manual) continue;
        reloadGameWebview(acc, wc, `memória em ${mb} MB`);
    }
}
setInterval(checkGameWebviewMemory, 5 * 60_000).unref?.();

function syncWebviewThrottling() {
    for (const [acc, wc] of webviewContentsByAcc) {
        if (!wc || wc.isDestroyed()) continue;
        const hidden = !hubWindowVisible || !visibleWebviewAccounts.has(acc);
        if (webviewThrottleState.get(acc) === hidden) continue;
        webviewThrottleState.set(acc, hidden);
        try { wc.setFrameRate?.(hidden ? 12 : 60); } catch { /* ignore */ }
        try { wc.send('pb-direct-throttle', { hidden }); } catch { /* ignore */ }
    }
}

function registerWebviewSecurity() {
    const preloadPath = join(HERE, 'webview-preload.cjs');

    app.on('web-contents-created', (_event, contents) => {
        contents.on('will-attach-webview', (ev, webPreferences, params) => {
            const partition = String(params.partition || '');
            if (!/^persist:conta[1-4]$/.test(partition)) {
                ev.preventDefault();
                return;
            }
            const src = String(params.src || '');
            let allowedSrc = src === 'about:blank' || src === '';
            if (!allowedSrc) {
                try {
                    allowedSrc = new URL(src).origin === GAME_ORIGIN;
                } catch {
                    allowedSrc = false;
                }
            }
            if (!allowedSrc) {
                ev.preventDefault();
                return;
            }
            delete webPreferences.enableBlinkFeatures;
            Object.assign(webPreferences, {
                nodeIntegration: false,
                nodeIntegrationInSubFrames: false,
                nodeIntegrationInWorker: false,
                contextIsolation: true,
                sandbox: false,
                webSecurity: true,
                webviewTag: false,
                backgroundThrottling: false,
                autoplayPolicy: 'no-user-gesture-required',
                preload: preloadPath,
            });
        });

        if (contents.getType() !== 'webview') return;
        let ownerAcc = 0;
        for (const acc of ACCOUNT_IDS) {
            if (contents.session === session.fromPartition(`persist:conta${acc}`)) {
                ownerAcc = acc;
                break;
            }
        }
        if (ownerAcc) {
            webviewContentsByAcc.set(ownerAcc, contents);
            webviewAccByWcId.set(contents.id, ownerAcc);
            webviewThrottleState.delete(ownerAcc);
            syncWebviewThrottling();
            contents.on('dom-ready', () => {
                webviewThrottleState.delete(ownerAcc);
                syncWebviewThrottling();
                sendPendingAutofill(ownerAcc, contents);
            });
            watchGameWebview(ownerAcc, contents);
            contents.once('destroyed', () => {
                if (webviewContentsByAcc.get(ownerAcc) === contents) webviewContentsByAcc.delete(ownerAcc);
                webviewAccByWcId.delete(contents.id);
                webviewThrottleState.delete(ownerAcc);
            });
        }
        try { contents.setAudioMuted(true); } catch { /* ignore */ }

        contents.setWindowOpenHandler(({ url }) => {
            try {
                const parsed = new URL(url);
                // Permite popups de autenticacao OAuth (Google/Discord) dentro do proprio fluxo ou abre links externos no perfil da conta
                if (/^(?:accounts\.google\.com|discord\.com|pokeidle\.io)$/i.test(parsed.hostname)) {
                    return { action: 'allow' };
                }
                if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                    const isLiveHost = /(?:^|\.)(?:twitch\.tv|kick\.com)$/i.test(parsed.hostname);
                    let ownerAccount = 1;
                    for (const acc of ACCOUNT_IDS) {
                        if (contents.session === session.fromPartition(`persist:conta${acc}`)) {
                            ownerAccount = acc;
                            break;
                        }
                    }
                    const ctrl = servers.get(ownerAccount)?.instance?.controller;
                    if (ctrl?.openExternalUrl) {
                        ctrl.openExternalUrl(parsed.toString(), { forLives: isLiveHost })
                            .then((opened) => {
                                if (!opened) shell.openExternal(parsed.toString()).catch(() => {});
                            })
                            .catch(() => shell.openExternal(parsed.toString()).catch(() => {}));
                    } else {
                        shell.openExternal(url).catch(() => {});
                    }
                }
            } catch {
                // ignora URL invalida
            }
            return { action: 'deny' };
        });
    });
}

function cleanBrowserUserAgent(rawUa) {
    return String(rawUa || '').replace(/\s*Electron\/[^\s]+/gi, '').trim();
}

async function seedTwitchCookiesInPartition(acc, creds) {
    if (!creds?.twitchToken) return;
    const ses = session.fromPartition(`persist:conta${acc}`);
    const exp = Math.floor(Date.now() / 1000) + 180 * 86400;
    try {
        const existing = await ses.cookies.get({ domain: 'twitch.tv', name: 'auth-token' });
        if (!existing.some((c) => c.value === creds.twitchToken)) {
            await ses.cookies.set({
                url: 'https://www.twitch.tv',
                domain: '.twitch.tv',
                path: '/',
                name: 'auth-token',
                value: creds.twitchToken,
                secure: true,
                httpOnly: false,
                sameSite: 'no_restriction',
                expirationDate: exp,
            });
        }
        if (creds.twitchDeviceId) {
            const existingDev = await ses.cookies.get({ domain: 'twitch.tv', name: 'unique_id' });
            if (!existingDev.some((c) => c.value === creds.twitchDeviceId)) {
                await ses.cookies.set({
                    url: 'https://www.twitch.tv',
                    domain: '.twitch.tv',
                    path: '/',
                    name: 'unique_id',
                    value: creds.twitchDeviceId,
                    secure: true,
                    httpOnly: false,
                    sameSite: 'no_restriction',
                    expirationDate: exp,
                });
            }
        }
    } catch {
        // segue mesmo se o cookie ja existir em outro formato
    }
}

function createCompactActionPopup({ key, account, title, width, height, url, allowedPopupHosts = [], onClosed = null }) {
    const existing = actionPopups.get(key);
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore();
        existing.show();
        existing.focus();
        return existing;
    }

    const icon = getAppIcon();
    const popup = new BrowserWindow({
        width,
        height,
        minWidth: 360,
        minHeight: 460,
        parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
        autoHideMenuBar: true,
        backgroundColor: '#0e0e10',
        title,
        ...(icon ? { icon } : {}),
        webPreferences: {
            partition: `persist:conta${account}`,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    const cleanUa = cleanBrowserUserAgent(popup.webContents.getUserAgent());
    if (cleanUa) popup.webContents.setUserAgent(cleanUa);

    popup.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
        try {
            const parsed = new URL(nextUrl);
            if (allowedPopupHosts.some((re) => re.test(parsed.hostname))) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: {
                        autoHideMenuBar: true,
                        width: 520,
                        height: 680,
                        webPreferences: {
                            partition: `persist:conta${account}`,
                            contextIsolation: true,
                            nodeIntegration: false,
                            sandbox: true,
                        },
                    },
                };
            }
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                shell.openExternal(parsed.toString()).catch(() => {});
            }
        } catch {
            // ignora URL invalida
        }
        return { action: 'deny' };
    });

    actionPopups.set(key, popup);
    popup.on('closed', () => {
        if (actionPopups.get(key) === popup) actionPopups.delete(key);
        if (typeof onClosed === 'function') onClosed();
    });
    void popup.loadURL(url, cleanUa ? { userAgent: cleanUa } : undefined);
    return popup;
}

async function openEmbeddedVotePopup(acc) {
    const entry = servers.get(acc);
    if (!entry) return false;
    const { controller } = entry.instance;
    let snap = controller.getSnapshot({ includeHunts: false, advisorLists: false });
    if (!snap?.vote?.url) {
        await controller.refreshVoteStatus({ force: true });
        snap = controller.getSnapshot({ includeHunts: false, advisorLists: false });
    }
    const targetUrl = snap?.vote?.url;
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return false;
    const nick = snap?.trainer?.nick && snap.trainer.nick !== '-'
        ? snap.trainer.nick
        : (snap?.session?.nick || `Conta ${acc}`);

    createCompactActionPopup({
        key: `vote:${acc}`,
        account: acc,
        title: `Vote & Ganhe · Conta ${acc} (${nick})`,
        width: 560,
        height: 740,
        url: targetUrl,
        allowedPopupHosts: [/(?:^|\.)(?:idlehub\.io|google\.com|gstatic\.com|pokeidle\.io)$/i],
        onClosed: () => {
            void controller.refreshVoteStatus({ force: true });
        },
    });
    return true;
}

async function openEmbeddedTwitchChestPopup(acc, rawChannel) {
    const entry = servers.get(acc);
    if (!entry) return false;
    const channel = String(rawChannel || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(channel)) return false;
    const { controller } = entry.instance;
    const creds = controller.getLiveCredentials?.() || {};
    await seedTwitchCookiesInPartition(acc, creds);

    createCompactActionPopup({
        key: `chest:${acc}:${channel}`,
        account: acc,
        title: `Caixinha +50 · ${channel} (Conta ${acc})`,
        width: 400,
        height: 580,
        url: `https://www.twitch.tv/popout/${encodeURIComponent(channel)}/chat`,
        allowedPopupHosts: [/(?:^|\.)twitch\.tv$/i],
        onClosed: () => {
            controller.triggerAction('run-lives');
        },
    });
    return true;
}

// Resgate da caixinha +50 sem o usuario ver o chat: a API GQL barra o claim com
// IntegrityCheckFailed, entao o clique acontece dentro do proprio chat popout da
// Twitch (que gera o token de integridade sozinho), numa janela invisivel e
// sem foco na particao da conta.
const CHEST_PROBE_JS = `(() => {
    const re = /claim bonus|resgatar b[oô]nus|obter b[oô]nus|reivindicar b[oô]nus/i;
    const icon = document.querySelector('.claimable-bonus__icon');
    let btn = icon ? icon.closest('button') : null;
    if (!btn) {
        btn = Array.from(document.querySelectorAll('button[aria-label]'))
            .find((b) => re.test(b.getAttribute('aria-label') || '')) || null;
    }
    const points = Boolean(document.querySelector('[data-test-selector="community-points-summary"]'));
    if (!btn) return { state: 'waiting', points };
    btn.scrollIntoView({ block: 'center', inline: 'center' });
    const r = btn.getBoundingClientRect();
    return { state: 'claimable', points, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const CHEST_JS_CLICK = `(() => {
    const re = /claim bonus|resgatar b[oô]nus|obter b[oô]nus|reivindicar b[oô]nus/i;
    const icon = document.querySelector('.claimable-bonus__icon');
    const btn = (icon && icon.closest('button')) ||
        Array.from(document.querySelectorAll('button[aria-label]')).find((b) => re.test(b.getAttribute('aria-label') || ''));
    if (!btn) return false;
    btn.click();
    return true;
})()`;

const chestClaimsInFlight = new Map(); // `${acc}:${channel}` -> Promise

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function runHiddenTwitchChestClaim(acc, channel) {
    const win = new BrowserWindow({
        width: 420,
        height: 640,
        show: false,
        frame: false,
        focusable: false,
        skipTaskbar: true,
        opacity: 0,
        backgroundColor: '#0e0e10',
        webPreferences: {
            partition: `persist:conta${acc}`,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
        },
    });
    try { win.webContents.setFrameRate?.(5); } catch { /* ignore */ }
    const probe = async () => {
        if (win.isDestroyed()) return { state: 'closed' };
        try {
            return await win.webContents.executeJavaScript(CHEST_PROBE_JS, true);
        } catch {
            return { state: 'waiting', points: false };
        }
    };
    try {
        win.setIgnoreMouseEvents(true);
        win.webContents.setAudioMuted(true);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const cleanUa = cleanBrowserUserAgent(win.webContents.getUserAgent());
        if (cleanUa) win.webContents.setUserAgent(cleanUa);
        // Janela "visivel" para o Chromium (opacidade 0, sem foco, ignora mouse)
        // para o chat nao ficar congelado como aba em segundo plano.
        win.once('ready-to-show', () => {
            if (!win.isDestroyed()) win.showInactive();
        });
        await win.loadURL(
            `https://www.twitch.tv/popout/${encodeURIComponent(channel)}/chat`,
            cleanUa ? { userAgent: cleanUa } : undefined
        ).catch(() => {});

        const deadline = Date.now() + 25_000;
        let pointsSince = 0;
        let found = null;
        while (Date.now() < deadline) {
            const st = await probe();
            if (st?.state === 'closed') return { ok: false, reason: 'closed' };
            if (st?.state === 'claimable') {
                found = st;
                break;
            }
            if (st?.points && !pointsSince) pointsSince = Date.now();
            // Pontos do canal carregaram e a caixinha nao apareceu: ja foi resgatada ou expirou
            if (pointsSince && Date.now() - pointsSince > 8_000) {
                return { ok: false, reason: 'no-chest' };
            }
            await waitMs(750);
        }
        if (!found) return { ok: false, reason: pointsSince ? 'no-chest' : 'not-loaded' };

        // 1) clique "real" injetado no renderer; 2) se nao sumir, clique via DOM
        for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
            win.webContents.sendInputEvent({ type, x: found.x, y: found.y, button: 'left', clickCount: 1 });
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            for (let i = 0; i < 8; i++) {
                await waitMs(500);
                const st = await probe();
                if (st?.state !== 'claimable') return { ok: true };
            }
            if (attempt === 0) {
                await win.webContents.executeJavaScript(CHEST_JS_CLICK, true).catch(() => false);
            }
        }
        return { ok: false, reason: 'click-ignored' };
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

async function claimTwitchChestFromHud(acc, rawChannel, { fallbackPopup = true } = {}) {
    const entry = servers.get(acc);
    if (!entry) return { ok: false, error: `Conta ${acc} nao inicializada.` };
    const channel = String(rawChannel || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(channel)) return { ok: false, error: 'Canal invalido.' };
    const { controller } = entry.instance;
    const creds = controller.getLiveCredentials?.() || {};
    if (!creds.twitchToken) {
        return { ok: false, error: 'Conecte a Twitch nesta conta para resgatar a caixinha pela HUD.' };
    }

    const key = `${acc}:${channel}`;
    if (!chestClaimsInFlight.has(key)) {
        const job = (async () => {
            await seedTwitchCookiesInPartition(acc, creds);
            try {
                return await runHiddenTwitchChestClaim(acc, channel);
            } catch (err) {
                return { ok: false, reason: 'error', detail: String(err?.message || err) };
            }
        })().finally(() => chestClaimsInFlight.delete(key));
        chestClaimsInFlight.set(key, job);
    }
    const res = await chestClaimsInFlight.get(key);
    if (res.ok) controller.noteLiveChestClaimed?.(channel, fallbackPopup ? 'hud' : 'auto');
    controller.triggerAction('refresh-lives');

    if (res.ok) return { ok: true, message: `Caixinha +50 resgatada em ${channel}.` };
    if (res.reason === 'no-chest') {
        return { ok: false, error: `Nenhuma caixinha disponivel em ${channel} agora (ja resgatada ou expirou).` };
    }
    if (!fallbackPopup) return { ok: false, reason: res.reason, error: `Resgate automatico falhou em ${channel} (${res.reason}).` };
    // Nao conseguiu sozinho: abre o chat leve visivel como plano B
    await openEmbeddedTwitchChestPopup(acc, channel);
    return {
        ok: false,
        fallback: true,
        error: `Nao deu para resgatar sozinho em ${channel}; abri o chat leve para voce clicar.`,
    };
}

// Resgate automatico: quando a Twitch marca a caixinha como manual (GQL barrado),
// o Hub resgata pela janela oculta, uma por vez, sem o usuario clicar.
const AUTO_CHEST_TICK_MS = 15_000;
const autoChestNextTry = new Map(); // `${acc}:${channel}` -> timestamp
let autoChestBusy = false;
let autoChestTimer = null;

function nextAutoChestCandidate() {
    const now = Date.now();
    for (const acc of ACCOUNT_IDS) {
        const entry = servers.get(acc);
        if (!entry) continue;
        const snap = entry.instance.controller.getSnapshot({ includeHunts: false, advisorLists: false });
        if (snap?.config?.liveAutoClaimChest === false || snap?.config?.liveEnabled === false || snap?.config?.liveWatchTwitch === false) continue;
        for (const [channel, st] of Object.entries(snap?.lives?.twitch || {})) {
            if (!st?.manualChest) continue;
            const key = `${acc}:${channel}`;
            if (chestClaimsInFlight.has(key)) continue;
            if ((autoChestNextTry.get(key) || 0) > now) continue;
            return { acc, channel, key };
        }
    }
    return null;
}

async function autoChestTick() {
    if (autoChestBusy) return;
    const cand = nextAutoChestCandidate();
    if (!cand) return;
    autoChestBusy = true;
    try {
        const res = await claimTwitchChestFromHud(cand.acc, cand.channel, { fallbackPopup: false });
        if (res.ok) {
            autoChestNextTry.delete(cand.key);
        } else {
            // sem caixinha: confere de novo em 2 min; falha de verdade: espera 10 min
            const wait = res.reason === 'no-chest' ? 2 * 60_000 : 10 * 60_000;
            autoChestNextTry.set(cand.key, Date.now() + wait);
        }
    } catch {
        autoChestNextTry.set(cand.key, Date.now() + 10 * 60_000);
    } finally {
        autoChestBusy = false;
    }
}

function startAutoChestWatcher() {
    if (autoChestTimer) return;
    autoChestTimer = setInterval(() => void autoChestTick(), AUTO_CHEST_TICK_MS);
    autoChestTimer.unref?.();
}

// ===== Sequencia de lives e seguir automatico =====
// Os pings simulados do bot contam minutos e pontos, mas a sequencia de lives
// (watch streak) so aparece quando a Twitch ve um player de verdade tocando.
// O Hub abre a pagina do canal numa janela invisivel da particao da conta
// (160p, sem som), assiste os primeiros minutos de cada transmissao e fecha.
// Na mesma visita, clica em Seguir se a conta ainda nao segue o canal.
const LIVE_WATCH_TICK_MS = 30_000;
const LIVE_WATCH_MINUTES = 15;
const LIVE_WATCH_MAX_PARALLEL = 2;
const LIVE_WATCH_STATE_PATH = join(DATA_ROOT, '.pokebot-live-streaks.json');
const LIVE_WATCH_REASONS = {
    'not-logged': 'a Twitch não está logada nesta conta, reconecte a Twitch',
    'no-video': 'o player não carregou o vídeo',
    short: 'a live caiu antes de completar o tempo',
    closed: 'janela fechada',
    error: 'erro inesperado',
    'follow-failed': 'não encontrei o botão Seguir',
};
const liveWatchJobs = new Map(); // `${acc}:${channel}` -> { win }
const liveWatchRetryAt = new Map();
let liveWatchTimer = null;
let liveWatchState = loadLiveWatchState();

function loadLiveWatchState() {
    try {
        const raw = JSON.parse(readFileSync(LIVE_WATCH_STATE_PATH, 'utf8'));
        const cutoff = Date.now() - 7 * 86_400_000;
        const watched = {};
        for (const [k, v] of Object.entries(raw?.watched || {})) {
            if (v && Number(v.at) > cutoff) watched[k] = v;
        }
        const followed = raw?.followed && typeof raw.followed === 'object' ? raw.followed : {};
        return { watched, followed };
    } catch {
        return { watched: {}, followed: {} };
    }
}

function saveLiveWatchState() {
    try { writeFileSync(LIVE_WATCH_STATE_PATH, JSON.stringify(liveWatchState)); } catch { /* ignore */ }
}

const WATCH_QUALITY_JS = `(() => {
    try {
        const want = '{"default":"160p30"}';
        if (localStorage.getItem('video-quality') === want) return false;
        localStorage.setItem('video-quality', want);
        return true;
    } catch { return false; }
})()`;

const WATCH_PROBE_JS = `(() => {
    const q = (s) => document.querySelector(s);
    const gate = q('[data-a-target="content-classification-gate-overlay-start-watching-button"], [data-a-target="player-overlay-mature-accept"]');
    if (gate) gate.click();
    const v = q('video');
    if (v && v.paused) { try { v.play().catch(() => {}); } catch { /* ignore */ } }
    const fb = q('[data-a-target="follow-button"]');
    let follow = null;
    if (fb) {
        fb.scrollIntoView({ block: 'center', inline: 'center' });
        const r = fb.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) follow = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
    // Deslogado a Twitch tambem mostra o menu de usuario: so o botao "Entrar" e confiavel
    const loggedOut = Boolean(q('[data-a-target="login-button"]'));
    return {
        loggedIn: !loggedOut && Boolean(q('[data-a-target="user-menu-toggle"]')),
        loggedOut,
        following: Boolean(q('[data-a-target="unfollow-button"]')),
        follow,
        playing: Boolean(v && !v.paused && v.readyState >= 2),
        t: v ? Number(v.currentTime) || 0 : -1,
    };
})()`;

const WATCH_FOLLOW_DOM_CLICK = `(() => {
    const fb = document.querySelector('[data-a-target="follow-button"]');
    if (!fb) return false;
    fb.click();
    return true;
})()`;

async function runHiddenTwitchWatch(acc, channel, job, { watchMs, follow, onProgress }) {
    const win = new BrowserWindow({
        width: 480,
        height: 360,
        show: false,
        frame: false,
        focusable: false,
        skipTaskbar: true,
        opacity: 0,
        backgroundColor: '#0e0e10',
        webPreferences: {
            partition: `persist:conta${acc}`,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
            autoplayPolicy: 'no-user-gesture-required',
        },
    });
    try { win.webContents.setFrameRate?.(5); } catch { /* ignore */ }
    job.win = win;
    const result = { ok: false, watchedSec: 0, following: false, followedNow: false, reason: '' };
    const probe = async () => {
        if (win.isDestroyed()) return null;
        try {
            return await win.webContents.executeJavaScript(WATCH_PROBE_JS, true);
        } catch {
            return {};
        }
    };
    try {
        win.setIgnoreMouseEvents(true);
        win.webContents.setAudioMuted(true);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const cleanUa = cleanBrowserUserAgent(win.webContents.getUserAgent());
        if (cleanUa) win.webContents.setUserAgent(cleanUa);
        // "Visivel" para o Chromium (opacidade 0, sem foco), senao o player pausa
        win.once('ready-to-show', () => {
            if (!win.isDestroyed()) win.showInactive();
        });
        const url = `https://www.twitch.tv/${encodeURIComponent(channel)}`;
        const load = () => win.loadURL(url, cleanUa ? { userAgent: cleanUa } : undefined).catch(() => {});
        await load();
        if (win.isDestroyed()) return { ...result, reason: 'closed' };
        const changedQuality = await win.webContents.executeJavaScript(WATCH_QUALITY_JS, true).catch(() => false);
        if (changedQuality) await load();

        const started = Date.now();
        const hardDeadline = started + (watchMs > 0 ? watchMs + 4 * 60_000 : 60_000);
        let lastT = -1;
        let followClicks = 0;
        let lastProgressMin = -1;
        while (Date.now() < hardDeadline) {
            await waitMs(5_000);
            const st = await probe();
            if (!st) {
                result.reason = 'closed';
                break;
            }
            if (st.loggedOut && !st.loggedIn && Date.now() - started > 15_000) {
                result.reason = 'not-logged';
                break;
            }
            if (st.following) result.following = true;
            if (follow && !result.following && st.loggedIn && st.follow && followClicks < 3) {
                followClicks += 1;
                if (followClicks < 3) {
                    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
                        win.webContents.sendInputEvent({ type, x: st.follow.x, y: st.follow.y, button: 'left', clickCount: 1 });
                    }
                } else {
                    await win.webContents.executeJavaScript(WATCH_FOLLOW_DOM_CLICK, true).catch(() => false);
                }
            }
            if (watchMs > 0 && st.playing) {
                if (st.t > lastT) {
                    if (lastT >= 0) result.watchedSec += 5;
                    lastT = st.t;
                } else if (st.t < lastT && st.t > 0) {
                    // Reset de currentTime por transicao de anuncio / MSE
                    result.watchedSec += 5;
                    lastT = st.t;
                }
            }
            const min = Math.floor(result.watchedSec / 60);
            if (watchMs > 0 && min !== lastProgressMin) {
                lastProgressMin = min;
                onProgress?.(min);
            }
            const elapsed = Date.now() - started;
            const watchDone = watchMs <= 0 || result.watchedSec * 1000 >= watchMs;
            const followDone = !follow || result.following || followClicks >= 3 || elapsed > 60_000;
            if (watchDone && followDone) break;
            if (watchMs > 0 && result.watchedSec === 0 && elapsed > 120_000) {
                result.reason = 'no-video';
                break;
            }
        }
        result.followedNow = follow && result.following && followClicks > 0;
        result.ok = watchMs > 0 ? result.watchedSec * 1000 >= watchMs : result.following;
        if (!result.ok && !result.reason) result.reason = watchMs > 0 ? 'short' : 'follow-failed';
        return result;
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

function liveWatchCandidates() {
    const now = Date.now();
    const out = [];
    for (const acc of ACCOUNT_IDS) {
        const entry = servers.get(acc);
        if (!entry) continue;
        const ctrl = entry.instance.controller;
        const creds = ctrl.getLiveCredentials?.() || {};
        if (!creds.twitchToken) continue;
        const snap = ctrl.getSnapshot({ includeHunts: false, advisorLists: false });
        const cfg = snap?.config || {};
        if (cfg.liveEnabled === false) continue;
        const wantWatch = cfg.liveStreakWatch !== false && cfg.liveWatchTwitch !== false;
        const wantFollow = cfg.liveAutoFollow !== false;
        if (!wantWatch && !wantFollow) continue;
        for (const [rawCh, st] of Object.entries(snap?.lives?.twitch || {})) {
            const channel = String(rawCh || '').toLowerCase();
            if (!/^[a-z0-9_]{1,40}$/.test(channel)) continue;
            const key = `${acc}:${channel}`;
            if (liveWatchJobs.has(key) || (liveWatchRetryAt.get(key) || 0) > now) continue;
            const watch = Boolean(wantWatch && st?.live && st.broadcastId &&
                liveWatchState.watched[key]?.broadcastId !== st.broadcastId);
            const follow = Boolean(wantFollow && !liveWatchState.followed[key]);
            if (watch || follow) {
                out.push({ acc, channel, key, ctrl, creds, watch, follow, broadcastId: st?.broadcastId || null });
            }
        }
    }
    return out.sort((a, b) => Number(b.watch) - Number(a.watch));
}

function startLiveWatchJob(cand) {
    const { acc, channel, key, ctrl, creds } = cand;
    const watchMs = cand.watch ? LIVE_WATCH_MINUTES * 60_000 : 0;
    const job = { win: null };
    liveWatchJobs.set(key, job);
    const progress = (minutes) => {
        if (!cand.watch) return;
        ctrl.noteLiveWatchSession?.(channel, {
            kind: 'watch', watching: true, ok: null, minutes, targetMinutes: LIVE_WATCH_MINUTES, reasonText: '',
        });
    };
    progress(0);
    void (async () => {
        let res;
        try {
            await seedTwitchCookiesInPartition(acc, creds);
            res = await runHiddenTwitchWatch(acc, channel, job, { watchMs, follow: cand.follow, onProgress: progress });
        } catch {
            res = { ok: false, watchedSec: 0, following: false, followedNow: false, reason: 'error' };
        } finally {
            liveWatchJobs.delete(key);
        }
        if (res.following) liveWatchState.followed[key] = Date.now();
        if (cand.watch && res.ok) {
            liveWatchState.watched[key] = {
                broadcastId: cand.broadcastId,
                at: Date.now(),
                minutes: Math.round(res.watchedSec / 60),
            };
        }
        saveLiveWatchState();
        if (!res.ok) {
            const waitMin = res.reason === 'follow-failed' ? 6 * 60 : res.reason === 'not-logged' ? 30 : 5;
            liveWatchRetryAt.set(key, Date.now() + waitMin * 60_000);
        }
        ctrl.noteLiveWatchSession?.(channel, {
            kind: cand.watch ? 'watch' : 'follow',
            watching: false,
            ok: res.ok,
            minutes: Math.round(res.watchedSec / 60),
            targetMinutes: LIVE_WATCH_MINUTES,
            following: res.following,
            followedNow: res.followedNow,
            reason: res.ok ? '' : res.reason,
            reasonText: res.ok ? '' : (LIVE_WATCH_REASONS[res.reason] || res.reason),
            broadcastId: cand.broadcastId,
        });
    })();
}

function liveWatchTick() {
    if (liveWatchJobs.size >= LIVE_WATCH_MAX_PARALLEL) return;
    for (const cand of liveWatchCandidates()) {
        if (liveWatchJobs.size >= LIVE_WATCH_MAX_PARALLEL) break;
        if (liveWatchJobs.has(cand.key)) continue;
        startLiveWatchJob(cand);
    }
}

// ===== Sons de alerta =====
// O som escolhido (link do myinstants ou de um arquivo de audio) e baixado uma vez
// para .pokebot-sounds e tocado pela janela do Hub, mesmo minimizada na bandeja.
const SOUND_DIR = join(DATA_ROOT, '.pokebot-sounds');
const SOUND_CFG_PATH = join(SOUND_DIR, 'sounds.json');
// Os 7 últimos são só avisos (sem som próprio): routine/accWarn/liveInfo são os toasts do Hub e
// os demais são avisos do Windows. Entram aqui para usar o mesmo arquivo e os mesmos botões Hub/Windows.
const SOUND_EVENTS = [
    'shinyMiss', 'shinyCaught', 'capture', 'rareDrop', 'error', 'chest', 'vote',
    'routine', 'accWarn', 'liveInfo', 'eventClosing', 'depotCapDanger', 'pityShiny', 'gymLost',
];
// canais padrão por evento: som, aviso no Hub (toast), aviso do Windows e lista do sino (bell)
// (volume opcional: capture nasce baixinho, por ser um som que repete a toda captura)
const ALERT_DEFAULTS = {
    shinyMiss: { enabled: true, toast: true, os: true, bell: true },
    shinyCaught: { enabled: true, toast: true, os: true, bell: true },
    // capture entra no sino agrupada por conta ("+N capturas"), então não polui
    capture: { enabled: true, toast: false, os: false, bell: true, volume: 0.35 },
    rareDrop: { enabled: false, toast: true, os: false, bell: true },
    error: { enabled: false, toast: true, os: true, bell: true },
    chest: { enabled: false, toast: true, os: false, bell: true },
    vote: { enabled: false, toast: true, os: false, bell: true },
    // só avisos (enabled fica true para o aviso do Windows seguir sem som, como antes)
    routine: { enabled: true, toast: false, os: false, bell: false },
    accWarn: { enabled: true, toast: true, os: false, bell: true },
    liveInfo: { enabled: true, toast: true, os: false, bell: false },
    eventClosing: { enabled: true, toast: false, os: true, bell: true },
    depotCapDanger: { enabled: true, toast: false, os: true, bell: true },
    pityShiny: { enabled: true, toast: false, os: true, bell: true },
    gymLost: { enabled: true, toast: false, os: true, bell: true },
};
// Sons padrao por alerta (baixados e cacheados localmente em .pokebot-sounds na primeira execucao).
const DEFAULT_SOUND_PRESETS = {
    shinyMiss: {
        url: 'https://www.myinstants.com/pt/instant/pokemon-escape-27107/',
        title: 'Pokemon Escape',
    },
    shinyCaught: {
        url: 'https://www.myinstants.com/pt/instant/pokemon-item-received-55816/',
        title: 'Pokemon Item Received',
    },
    rareDrop: {
        url: 'https://www.myinstants.com/pt/instant/ex-pull-36121/',
        title: 'Ex Pull',
    },
    error: {
        url: 'https://www.myinstants.com/pt/instant/low-hp-pokemon-64176/',
        title: 'Low HP Pokemon',
    },
};
const SOUND_MAX_BYTES = 5 * 1024 * 1024;
const SOUND_TICK_MS = 2_000;
const SOUND_EXT_BY_TYPE = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm' };
const SOUND_MIME_BY_EXT = { mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm' };
const SOUND_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const presetFetchInFlight = new Map();
let soundTimer = null;
let soundStartedAt = Date.now();
let soundCfg = loadSoundCfg();

function defaultSoundCfg() {
    const events = {};
    for (const ev of SOUND_EVENTS) events[ev] = { volume: 1, ...ALERT_DEFAULTS[ev], url: '', file: '', title: '' };
    return { enabled: true, volume: 0.8, events };
}

function loadSoundCfg() {
    const base = defaultSoundCfg();
    try {
        const raw = JSON.parse(readFileSync(SOUND_CFG_PATH, 'utf8'));
        const out = { ...base, ...raw, events: { ...base.events } };
        for (const ev of SOUND_EVENTS) {
            const merged = { ...base.events[ev], ...(raw?.events?.[ev] || {}) };
            const rawEvVol = merged.volume;
            merged.volume = rawEvVol != null && Number.isFinite(Number(rawEvVol))
                ? Math.min(1, Math.max(0, Number(rawEvVol)))
                : 1;
            out.events[ev] = merged;
        }
        out.volume = Math.min(1, Math.max(0, Number(out.volume ?? 0.8)));
        out.enabled = out.enabled !== false;
        return out;
    } catch {
        return base;
    }
}

function saveSoundCfg() {
    try {
        mkdirSync(SOUND_DIR, { recursive: true });
        writeFileSync(SOUND_CFG_PATH, JSON.stringify(soundCfg, null, 2), 'utf8');
    } catch { /* ignore */ }
}

function publicSoundCfg() {
    const events = {};
    for (const ev of SOUND_EVENTS) {
        const e = soundCfg.events[ev] || {};
        const preset = DEFAULT_SOUND_PRESETS[ev] || null;
        const hasCustom = Boolean(e.file && existsSync(join(SOUND_DIR, e.file)));
        events[ev] = {
            enabled: e.enabled !== false,
            toast: e.toast !== false,
            os: e.os !== false,
            bell: e.bell !== false,
            volume: e.volume != null && Number.isFinite(Number(e.volume))
                ? Math.min(1, Math.max(0, Number(e.volume)))
                : 1,
            url: hasCustom ? (e.url || '') : '',
            title: hasCustom ? (e.title || '') : (preset?.title || ''),
            defaultTitle: preset?.title || '',
            defaultUrl: preset?.url || '',
            custom: hasCustom,
            hasAudio: Boolean(hasCustom || preset),
        };
    }
    return { enabled: soundCfg.enabled, volume: soundCfg.volume, events };
}

async function fetchWithTimeout(url, ms = 12_000) {
    return fetch(url, { headers: { 'user-agent': SOUND_UA, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
}

async function readLimited(res) {
    const len = Number(res.headers.get('content-length') || 0);
    if (len > SOUND_MAX_BYTES) throw new Error('arquivo de som grande demais (máx. 5 MB)');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > SOUND_MAX_BYTES) throw new Error('arquivo de som grande demais (máx. 5 MB)');
    return buf;
}

function decodeHtmlEntities(str) {
    return String(str || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function audioExtFrom(type, url) {
    const t = String(type || '').split(';')[0].trim().toLowerCase();
    if (SOUND_EXT_BY_TYPE[t]) return SOUND_EXT_BY_TYPE[t];
    const m = /\.(mp3|ogg|wav|m4a|aac|webm)(?:$|[?#])/i.exec(String(url || ''));
    return m ? m[1].toLowerCase() : null;
}

function soundNameFromPath(u) {
    let name = 'som';
    try { name = decodeURIComponent(u.pathname.split('/').pop() || 'som'); } catch { /* ignore */ }
    return name.replace(/\.[a-z0-9]+$/i, '');
}

// Aceita link direto de audio ou pagina que aponte o audio (og:audio, como no myinstants).
async function resolveSoundLink(rawUrl) {
    let parsed;
    try { parsed = new URL(String(rawUrl || '').trim()); } catch { throw new Error('link inválido'); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('use um link http ou https');
    const res = await fetchWithTimeout(parsed.toString());
    if (!res.ok) throw new Error(`o site respondeu ${res.status}`);
    const type = res.headers.get('content-type') || '';
    const directExt = /^audio\//i.test(type) || /octet-stream/i.test(type) ? audioExtFrom(type, res.url || parsed.toString()) : null;
    if (directExt) {
        return { buf: await readLimited(res), ext: directExt, title: soundNameFromPath(parsed) };
    }
    if (!/html/i.test(type)) throw new Error('o link não é de um som nem de uma página com som');
    const html = (await readLimited(res)).toString('utf8');
    const meta = (prop) => {
        const re = new RegExp(`<meta[^>]+property=["']${prop}["'][^>]*content=["']([^"']+)["']`, 'i');
        const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*property=["']${prop}["']`, 'i');
        return decodeHtmlEntities((re.exec(html) || re2.exec(html) || [])[1] || '');
    };
    let audioUrl = meta('og:audio') || meta('og:audio:url') || meta('og:audio:secure_url');
    if (!audioUrl) {
        // myinstants e parecidos: o botao principal chama play('/media/sounds/x.mp3', ...)
        const m = /play\(\s*['"]([^'"]+\.(?:mp3|ogg|wav|m4a))['"]/i.exec(html)
            || /["'(]((?:https?:)?\/[^"'()\s]+\.(?:mp3|ogg|wav|m4a))(?:\?[^"'()\s]*)?["')]/i.exec(html);
        audioUrl = m ? decodeHtmlEntities(m[1]) : '';
    }
    if (!audioUrl) throw new Error('não achei o som nessa página');
    const abs = new URL(audioUrl, res.url || parsed.toString());
    if (abs.protocol !== 'https:' && abs.protocol !== 'http:') throw new Error('o som da página tem um link inválido');
    const audioRes = await fetchWithTimeout(abs.toString());
    if (!audioRes.ok) throw new Error(`o som respondeu ${audioRes.status}`);
    const ext = audioExtFrom(audioRes.headers.get('content-type'), abs.toString());
    if (!ext) throw new Error('o arquivo encontrado não é de áudio');
    const title = meta('og:title').replace(/\s+-\s+(?:Botão sonoro|Instant Sound Button|Myinstants).*$/i, '').trim()
        || soundNameFromPath(abs);
    return { buf: await readLimited(audioRes), ext, title };
}

function removeSoundFile(file) {
    if (!file) return;
    try { rmSync(join(SOUND_DIR, file), { force: true }); } catch { /* ignore */ }
}

async function setSoundFromLink(event, url) {
    if (!SOUND_EVENTS.includes(event)) return { ok: false, error: 'evento desconhecido' };
    try {
        const { buf, ext, title } = await resolveSoundLink(url);
        mkdirSync(SOUND_DIR, { recursive: true });
        const file = `${event}-${createHash('sha1').update(String(url)).digest('hex').slice(0, 10)}.${ext}`;
        writeFileSync(join(SOUND_DIR, file), buf);
        const prev = soundCfg.events[event] || {};
        if (prev.file && prev.file !== file) removeSoundFile(prev.file);
        soundCfg.events[event] = { ...prev, url: String(url).trim(), file, title: String(title || 'som').slice(0, 80) };
        saveSoundCfg();
        return { ok: true, cfg: publicSoundCfg() };
    } catch (err) {
        const msg = err?.name === 'TimeoutError' ? 'o site demorou demais para responder' : (err?.message || String(err));
        return { ok: false, error: msg };
    }
}

function findCachedPresetFile(event) {
    const preset = DEFAULT_SOUND_PRESETS[event];
    if (!preset?.url) return null;
    const hash = createHash('sha1').update(String(preset.url)).digest('hex').slice(0, 10);
    for (const ext of Object.keys(SOUND_MIME_BY_EXT)) {
        const candidate = `preset-${event}-${hash}.${ext}`;
        if (existsSync(join(SOUND_DIR, candidate))) return candidate;
    }
    return null;
}

async function ensureDefaultPresetFile(event) {
    const preset = DEFAULT_SOUND_PRESETS[event];
    if (!preset?.url) return null;
    const cached = findCachedPresetFile(event);
    if (cached) return cached;
    if (presetFetchInFlight.has(event)) return presetFetchInFlight.get(event);
    const task = (async () => {
        try {
            const { buf, ext } = await resolveSoundLink(preset.url);
            mkdirSync(SOUND_DIR, { recursive: true });
            const hash = createHash('sha1').update(String(preset.url)).digest('hex').slice(0, 10);
            const file = `preset-${event}-${hash}.${ext}`;
            writeFileSync(join(SOUND_DIR, file), buf);
            return file;
        } catch {
            return null;
        } finally {
            presetFetchInFlight.delete(event);
        }
    })();
    presetFetchInFlight.set(event, task);
    return task;
}

function warmDefaultSounds() {
    for (const ev of Object.keys(DEFAULT_SOUND_PRESETS)) {
        const e = soundCfg.events[ev];
        const hasCustom = Boolean(e?.file && existsSync(join(SOUND_DIR, e.file)));
        if (!hasCustom && !findCachedPresetFile(ev)) {
            void ensureDefaultPresetFile(ev);
        }
    }
}

async function soundDataUrl(event) {
    let file = soundCfg.events[event]?.file || null;
    if (file && !existsSync(join(SOUND_DIR, file))) {
        file = null;
    }
    if (!file && DEFAULT_SOUND_PRESETS[event]) {
        file = await ensureDefaultPresetFile(event);
    }
    if (!file) return null;
    try {
        const ext = file.split('.').pop().toLowerCase();
        return `data:${SOUND_MIME_BY_EXT[ext] || 'audio/mpeg'};base64,${readFileSync(join(SOUND_DIR, file)).toString('base64')}`;
    } catch {
        return null;
    }
}

function emitSound(event, info = {}) {
    if (!soundCfg.enabled || soundCfg.events[event]?.enabled === false) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('hub:play-sound', { event, ...info });
}

const alertBase = new Map(); // conta -> linha de base dos eventos ja vistos
let trayStateKey = '';
const trayIconCache = new Map();

function accountNickOf(snap, acc) {
    if (snap?.trainer?.nick && snap.trainer.nick !== '-') return snap.trainer.nick;
    return snap?.session?.nick || `Conta ${acc}`;
}

function notifyWindows(event, acc, title, body) {
    if (soundCfg.events[event]?.os === false) return;
    // com o Hub em foco o aviso ja aparece dentro dele
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) return;
    try {
        if (!Notification.isSupported()) return;
        const icon = getAppIcon();
        const n = new Notification({ title, body, silent: soundCfg.enabled && soundCfg.events[event]?.enabled !== false, ...(icon ? { icon } : {}) });
        n.on('click', () => showMainWindow(acc));
        n.show();
    } catch { /* aviso opcional */ }
}

// Lista do sino no Hub: vai sempre (o Hub filtra pelo canal "bell" de cada evento),
// mesmo com o som desligado ou o aviso do Windows suprimido.
function emitBell(event, acc, text, info = {}) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('hub:bell-event', { event, account: acc, text: String(text || ''), count: Number(info.count) || 1, ts: Date.now() });
}

function fireAlert(event, acc, title, body, info = {}) {
    emitBell(event, acc, body, info);
    emitSound(event, { account: acc, ...info });
    notifyWindows(event, acc, title, body);
}

// Som de captura comum: no máximo um a cada CAPTURE_SOUND_GAP_MS, mesmo com várias contas
// ou várias capturas no mesmo ciclo, para continuar sutil.
const CAPTURE_SOUND_GAP_MS = 700;
let lastCaptureSoundAt = 0;
function fireCaptureSound(acc, count) {
    emitBell('capture', acc, '', { count });
    const now = Date.now();
    if (now - lastCaptureSoundAt < CAPTURE_SOUND_GAP_MS) return;
    lastCaptureSoundAt = now;
    emitSound('capture', { account: acc, count });
}

function broadcastSoundCfg(invalidateEvent = null) {
    const payload = { cfg: publicSoundCfg(), invalidateEvent };
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('hub:sound-cfg-changed', payload);
    }
    for (const win of popoutWindows.values()) {
        if (win && !win.isDestroyed()) {
            win.webContents.send('hub:sound-cfg-changed', payload);
        }
    }
}

function alertTick() {
    const snaps = getAllSnapshots({ maxAgeMs: 1_000, liteOnly: true });
    const nowMs = Date.now();
    for (const acc of ACCOUNT_IDS) {
        const snap = snaps[acc];
        if (!snap) continue;
        const nick = accountNickOf(snap, acc);
        const missed = Array.isArray(snap.missedShinies) ? snap.missedShinies : [];
        const own = Array.isArray(snap.ownShinies) ? snap.ownShinies : [];
        const logs = Array.isArray(snap.logs) ? snap.logs : [];
        const rareList = Array.isArray(snap.drops?.recentRare)
            ? snap.drops.recentRare
            : (Array.isArray(snap.drops?.recent) ? snap.drops.recent.filter((d) => d?.rare) : []);
        const dropKeyOf = (d) => (Number(d?.id) > 0 ? Number(d.id) : Number(d?.ts || 0));
        const maxRareKey = rareList.reduce((m, d) => Math.max(m, dropKeyOf(d)), 0);
        const chests = new Set(Object.entries(snap.lives?.twitch || {}).filter(([, st]) => st?.manualChest).map(([ch]) => ch));
        const chestsClaimed = Number(snap.lives?.chestsClaimed || 0);
        const voteReady = Boolean(snap.vote?.available);
        const lastLogId = logs.length ? Number(logs[logs.length - 1].id || 0) : 0;

        const cap = snap.gameIntel?.cap || null;
        const maxCapPct = Math.max(Number(cap?.depot?.pct || 0), Number(cap?.colecao?.pct || 0));
        const capBand = cap?.anyDanger ? (maxCapPct >= 100 ? '100' : (maxCapPct >= 98 ? '98' : '95')) : '';
        const pityGarantido = Boolean(snap.gameIntel?.pityShiny?.garantido);
        const pityNoticeTs = Number(snap.gameIntel?.pityShiny?.notice?.ts || 0);
        const gymLoss = snap.gameIntel?.gyms?.lastLoss;
        const captures = Number(snap.stats?.captures || 0);

        const base = alertBase.get(acc);
        if (!base) {
            // primeira leitura: so marca a linha de base, sem tocar nada antigo
            alertBase.set(acc, {
                missTs: Math.max(soundStartedAt, ...missed.map((e) => Number(e?.ts) || 0)),
                ownTs: Math.max(0, ...own.map((e) => Number(e?.ts) || 0)),
                lastRareKey: maxRareKey,
                chests,
                chestsClaimed,
                voteReady,
                lastLogId,
                capBand,
                pityGarantido,
                pityNoticeTs,
                notifiedEvents: new Set(),
                gymLossId: Number(gymLoss?.id || 0),
                captures,
            });
            continue;
        }
        // captura comum: contador da sessão subiu (queda = sessão zerada, só atualiza a base)
        const freshCaptures = captures - Number(base.captures ?? captures);
        base.captures = captures;
        const freshMiss = missed.filter((e) => Number(e?.ts) > base.missTs);
        if (freshMiss.length) {
            base.missTs = Math.max(...freshMiss.map((e) => Number(e.ts)));
            const m = freshMiss[0];
            fireAlert('shinyMiss', acc, `Shiny escapou · Conta ${acc}`, `${nick} viu ${m.name || 'um shiny'}${m.level ? ` (Nv ${m.level})` : ''} e não capturou.`, { name: m.name || '', count: freshMiss.length });
        }
        const freshOwn = own.filter((e) => Number(e?.ts) > base.ownTs);
        if (freshOwn.length) {
            base.ownTs = Math.max(...freshOwn.map((e) => Number(e.ts)));
            const o = freshOwn[0];
            fireAlert('shinyCaught', acc, `Shiny capturado · Conta ${acc}`, `${nick} capturou ${o.name || 'um shiny'}${o.level ? ` (Nv ${o.level})` : ''}.`, { name: o.name || '' });
        }
        // o shiny já tem som próprio: não soma o de captura por cima
        if (freshCaptures > 0 && !freshOwn.length) fireCaptureSound(acc, freshCaptures);
        const freshRare = rareList.filter((d) => dropKeyOf(d) > base.lastRareKey);
        if (freshRare.length) {
            base.lastRareKey = Math.max(base.lastRareKey, ...freshRare.map(dropKeyOf));
            const topRare = freshRare[0];
            fireAlert('rareDrop', acc, `Drop raro · Conta ${acc}`, `${nick}: ${topRare.name} x${topRare.qty || 1}`, { name: topRare.name || '', count: freshRare.length });
        }
        const freshLogs = logs.filter((l) => Number(l.id || 0) > base.lastLogId);
        const freshErr = freshLogs.filter((l) => l.kind === 'error');
        if (freshErr.length) {
            fireAlert('error', acc, `Erro · Conta ${acc}`, `${nick}: ${String(freshErr[freshErr.length - 1].text || '').slice(0, 180)}`);
        }
        const freshPityLog = freshLogs.some((l) => /garantia de Lure ativada/i.test(String(l.text || '')));
        base.lastLogId = lastLogId;
        if (chestsClaimed > Number(base.chestsClaimed || 0)) {
            fireAlert('chest', acc, `Caixinha +50 · Conta ${acc}`, `${nick} resgatou +50 pontos na Twitch.`);
        }
        base.chestsClaimed = chestsClaimed;
        if (snap.config?.liveAutoClaimChest === false) {
            for (const ch of chests) {
                if (!base.chests.has(ch)) fireAlert('chest', acc, `Caixinha +50 · Conta ${acc}`, `Disponível em ${ch}.`, { name: ch });
            }
        }
        base.chests = chests;
        if (voteReady && !base.voteReady) fireAlert('vote', acc, `Voto liberado · Conta ${acc}`, 'Voto diário liberado no IdleHub.io.');
        base.voteReady = voteReady;

        if (capBand && capBand !== base.capBand) {
            const depCount = Number(cap?.depot?.count || 0);
            const colCount = Number(cap?.colecao?.count || 0);
            const alvo = colCount > depCount ? `Coleção (${colCount}/3000)` : `Depósito (${depCount}/3000)`;
            emitBell('depotCapDanger', acc, `${nick}: ${alvo} em ${Math.round(maxCapPct)}%. Venda, sacrifique ou limpe excedentes.`);
            notifyWindows('depotCapDanger', acc, `Capacidade crítica: Conta ${acc}`, `${nick}: ${alvo} em ${Math.round(maxCapPct)}%. Venda, sacrifique ou limpe excedentes.`);
        }
        base.capBand = capBand;

        if ((pityGarantido && !base.pityGarantido) || pityNoticeTs > base.pityNoticeTs || freshPityLog) {
            emitBell('pityShiny', acc, `${nick}: garantia de Lure ativada (50/50 bolas)!`);
            notifyWindows('pityShiny', acc, `Pity Shiny garantido: Conta ${acc}`, `${nick}: garantia de Lure ativada (50/50 bolas)!`);
        }
        base.pityGarantido = pityGarantido;
        base.pityNoticeTs = Math.max(base.pityNoticeTs || 0, pityNoticeTs);

        for (const evType of ['raid', 'showdown']) {
            const ev = snap.gameIntel?.upcomingEvents?.[evType];
            if (!ev || ev.inscrito) continue;
            const refTime = ev.active ? Number(ev.endsAt || 0) : Number(ev.startsAt || 0);
            const remMs = refTime > nowMs ? refTime - nowMs : 0;
            if (remMs > 0 && remMs <= 30 * 60_000) {
                const evKey = `${evType}:${refTime}`;
                if (!base.notifiedEvents.has(evKey)) {
                    base.notifiedEvents.add(evKey);
                    const evLabel = evType === 'raid' ? 'Raid Gigantamax' : 'Showdown';
                    const minLeft = Math.max(1, Math.ceil(remMs / 60_000));
                    emitBell('eventClosing', acc, `${nick} ainda não está inscrito (${minLeft} min restantes).`);
                    notifyWindows('eventClosing', acc, `${evLabel} fechando: Conta ${acc}`, `${nick} ainda não está inscrito (${minLeft} min restantes).`);
                }
            }
        }

        if (gymLoss?.id > base.gymLossId) {
            base.gymLossId = gymLoss.id;
            const detail = `${nick}: ${gymLoss.detail}`;
            emitBell('gymLost', acc, detail);
            notifyWindows('gymLost', acc, `Ginásio perdido: Conta ${acc}`, detail);
        }
    }
    updateTrayState(snaps);
}

// Estado geral para o ícone da bandeja: erro > atenção > farmando > parado
function overallTrayState(snaps) {
    let state = 'idle';
    const now = Date.now();
    for (const acc of ACCOUNT_IDS) {
        const s = snaps[acc];
        if (!s) continue;
        if (s.status === 'error') return 'error';
        const recentMiss = (s.missedShinies || []).some((e) => now - Number(e?.ts || 0) < 10 * 60_000);
        if (s.status === 'paused' || recentMiss || (s.modeWarnings || []).some((w) => w.severity === 'danger')) state = 'warn';
        else if (state === 'idle' && (s.status === 'connected' || s.status === 'bridge')) state = 'ok';
    }
    return state;
}

const TRAY_DOT = { ok: [16, 185, 129], warn: [245, 158, 11], error: [239, 68, 68], idle: [100, 116, 139] };

function trayIconFor(state) {
    if (trayIconCache.has(state)) return trayIconCache.get(state);
    const baseIcon = getAppIcon();
    if (!baseIcon) return null;
    const size = 32;
    const img = baseIcon.resize({ width: size, height: size, quality: 'best' });
    const buf = Buffer.from(img.toBitmap());
    const [r, g, b] = TRAY_DOT[state] || TRAY_DOT.idle;
    const cx = size - 8;
    const cy = size - 8;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
            if (d > 8) continue;
            const i = (y * size + x) * 4; // BGRA
            if (d > 6.2) {
                buf[i] = 12; buf[i + 1] = 13; buf[i + 2] = 17; buf[i + 3] = 255;
            } else {
                buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = 255;
            }
        }
    }
    const out = nativeImage.createFromBitmap(buf, { width: size, height: size });
    trayIconCache.set(state, out);
    return out;
}

function updateTrayState(snaps) {
    if (!tray || tray.isDestroyed()) return;
    const state = overallTrayState(snaps);
    if (state !== trayStateKey) {
        trayStateKey = state;
        const img = trayIconFor(state);
        if (img && !img.isEmpty()) {
            try { tray.setImage(img); } catch { /* ignore */ }
        }
    }
    refreshTrayMenu(snaps);
}

function startSoundWatcher() {
    if (soundTimer) return;
    soundStartedAt = Date.now();
    soundTimer = setInterval(() => {
        try { alertTick(); } catch { /* ignore */ }
    }, SOUND_TICK_MS);
    soundTimer.unref?.();
}

function stopSoundWatcher() {
    if (soundTimer) clearInterval(soundTimer);
    soundTimer = null;
}


// ===== Janelas soltas (pop-out de painel) e mini-HUD =====
const popoutWindows = new Map(); // painel -> janela
let miniHudWindow = null;
const POPOUT_PANELS = new Set(['overview', 'assistant', 'automation', 'connections', 'lives', 'activity']);

function hubWindowPrefs() {
    return {
        preload: join(HERE, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: true,
    };
}

function openPopout(panel, account) {
    const key = POPOUT_PANELS.has(panel) ? panel : 'activity';
    const acc = ACCOUNT_IDS.includes(Number(account)) ? Number(account) : 1;
    const existing = popoutWindows.get(key);
    if (existing && !existing.isDestroyed()) {
        existing.webContents.send('hub:focus-account', acc);
        existing.show();
        existing.focus();
        return { ok: true };
    }
    const icon = getAppIcon();
    const win = new BrowserWindow({
        width: key === 'overview' ? 560 : 520,
        height: 760,
        minWidth: 380,
        minHeight: 360,
        autoHideMenuBar: true,
        backgroundColor: '#080d17',
        title: 'Assistente Idle',
        ...(icon ? { icon } : {}),
        webPreferences: hubWindowPrefs(),
    });
    popoutWindows.set(key, win);
    win.on('closed', () => {
        if (popoutWindows.get(key) === win) popoutWindows.delete(key);
    });
    void win.loadFile(join(HERE, 'renderer.html'), { query: { popout: key, acc: String(acc) } });
    return { ok: true };
}

function toggleMiniHud(force = null) {
    const want = force == null ? !miniHudWindow : Boolean(force);
    if (!want) {
        if (miniHudWindow && !miniHudWindow.isDestroyed()) miniHudWindow.close();
        miniHudWindow = null;
        lastTraySignature = '';
        refreshTrayMenu();
        return false;
    }
    if (miniHudWindow && !miniHudWindow.isDestroyed()) {
        miniHudWindow.show();
        return true;
    }
    const win = new BrowserWindow({
        width: 340,
        height: 176,
        minWidth: 260,
        minHeight: 90,
        frame: false,
        resizable: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        transparent: false,
        backgroundColor: '#080d17',
        title: 'Assistente Idle Mini-HUD',
        webPreferences: hubWindowPrefs(),
    });
    win.setAlwaysOnTop(true, 'floating');
    miniHudWindow = win;
    win.on('closed', () => {
        if (miniHudWindow === win) miniHudWindow = null;
        lastTraySignature = '';
        refreshTrayMenu();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:minihud-state', false);
    });
    void win.loadFile(join(HERE, 'minihud.html'));
    lastTraySignature = '';
    refreshTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:minihud-state', true);
    return true;
}

function closeExtraWindows() {
    for (const win of popoutWindows.values()) {
        try { if (!win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
    }
    popoutWindows.clear();
    try { if (miniHudWindow && !miniHudWindow.isDestroyed()) miniHudWindow.destroy(); } catch { /* ignore */ }
    miniHudWindow = null;
}

function startLiveWatchManager() {
    // Lives desligadas neste fork (ver src/modules/live-rewards.js).
    if (isLivesDisabled()) return;
    if (liveWatchTimer) return;
    liveWatchTimer = setInterval(() => {
        try { liveWatchTick(); } catch { /* ignore */ }
    }, LIVE_WATCH_TICK_MS);
    liveWatchTimer.unref?.();
}

function stopLiveWatchJobs() {
    if (liveWatchTimer) {
        clearInterval(liveWatchTimer);
        liveWatchTimer = null;
    }
    for (const job of liveWatchJobs.values()) {
        try { if (job.win && !job.win.isDestroyed()) job.win.destroy(); } catch { /* ignore */ }
    }
}

const DIRECT_CONTROLLER_ACTIONS = new Set([
    'hunt-unlock',
    'hunt-go',
    'team-apply',
    'hunt-move-cancel',
    'hunt-auto',
    'assistant-daily-start',
    'assistant-daily-stop',
    'assistant-buy',
    'manual-take',
    'manual-release',
    'manual-input',
    'outland-tier',
    'prey-regions',
    'craft-shiny-egg',
    'claim-all',
    'sacrifice-run',
    'sacrifice-bone',
    'oferenda-run',
    'auto-colecao',
    'auto-venda-depot',
    'craft-shiny-stone',
    'craft-mega',
    'open-box',
    'raid-enroll',
    'showdown-enroll',
    'camp-enroll',
    'boss-enter',
    'boss-auto',
    'boss-leave',
    'mistico-enter',
    'safari-enter',
    'gym-info',
    'gym-challenge',
    'bike-equip',
    'bike-craft',
    'bike-fabricar',
    'house-use',
    'house-craft',
    'house-fabricar',
    'team-active',
    'evolve-pokemon',
    'refine-pokemon',
    'zmove-toggle',
    'reduce-level',
    'pvp-save-formation',
    'apply-pvp-team',
    'resume-pvp',
    'csv-export',
    'sniper-scan-now',
    'trainer-step-now',
    'incubator-run',
    'pokemon-mega',
    'tm-apply',
    'team-move',
    'raid-team-auto',
    'raid-team-save',
    'raid-refresh',
    'treino-lutar',
    'market-edit',
    'market-cancel',
    'market-cancel-batch',
    'market-quote-batch',
    'wiki-economy',
    'oferenda-all',
    'oferenda-protected',
    'bag-discard',
    'use-item',
    'guild-boss-raid',
]);

function startJornadaPilot() {
    const storage = createJornadaStorage({ directory: app.getPath('userData'), safeStorage });
    jornadaPilot = createJornadaPilot({
        storage,
        onState(state) {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:jornada-state', state);
        },
        onAlert(alert) {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (!(mainWindow.isVisible() && mainWindow.isFocused()) && Notification.isSupported()) {
                try {
                    const notice = new Notification({ title: 'Jornada PokeNex', body: alert.text, silent: true });
                    notice.on('click', () => showMainWindow());
                    notice.show();
                    return;
                } catch { /* usa o aviso no próprio Hub */ }
            }
            mainWindow.webContents.send('hub:jornada-alert', alert);
        }
    });
    void jornadaPilot.restore();
    jornadaTimer = setInterval(() => void jornadaPilot.refresh(), JORNADA_POLL_MS);
    jornadaTimer.unref();
}

// ===== Tela inicial: contas, login e cadastro =====
let credentialVault = null;
const pendingAutofill = new Map(); // conta -> tentativas restantes
function getVault() {
    if (!credentialVault) credentialVault = createCredentialVault({ directory: app.getPath('userData'), safeStorage });
    return credentialVault;
}
function sendPendingAutofill(acc, contents) {
    const left = pendingAutofill.get(acc) || 0;
    if (left <= 0 || !contents || contents.isDestroyed()) return;
    let origin = '';
    try { origin = new URL(contents.getURL()).origin; } catch { /* ignore */ }
    if (origin !== 'https://pokeidle.io') return;
    const cred = getVault().get(acc);
    if (!cred || cred.method !== 'senha') {
        pendingAutofill.delete(acc);
        return;
    }
    pendingAutofill.set(acc, left - 1);
    const payload = cred.mode === 'criar'
        ? { mode: 'signup', nick: cred.nick, email: cred.email, password: cred.password }
        : { mode: 'login', login: cred.login, password: cred.password, submit: true };
    contents.send('pb-autofill', payload);
}

function registerIpcHandlers() {
    ipcMain.handle('hub:start-get', () => {
        const vault = getVault();
        const ent = resolveEntitlements();
        return {
            accounts: vault.list(),
            canEncrypt: vault.canEncrypt(),
            plan: { key: ent.plan, label: ent.label, maxAccounts: ent.maxAccounts, features: ent.features },
        };
    });
    ipcMain.handle('hub:start-save', (_ev, { entries = [], remember = true } = {}) => {
        try {
            const res = getVault().save(entries, { remember });
            for (const e of entries) {
                const acc = Number(e?.slot);
                if (!ACCOUNT_IDS.includes(acc) || (e.method && e.method !== 'senha')) continue;
                pendingAutofill.set(acc, 3);
                const wc = webviewContentsByAcc.get(acc);
                if (wc && !wc.isDestroyed()) sendPendingAutofill(acc, wc);
            }
            return { ok: true, ...res };
        } catch (err) {
            return { ok: false, error: err?.message || 'Não deu para salvar as contas.' };
        }
    });
    ipcMain.handle('hub:start-forget', (_ev, { slot } = {}) => ({ ok: getVault().forget(slot) }));
    ipcMain.handle('hub:start-created', (_ev, { slot } = {}) => ({ ok: getVault().markCreated(slot) }));
    // Clique ou tecla seu no jogo embutido: a conta entra em controle manual por alguns minutos.
    ipcMain.on('hub:webview-user-input', (ev) => {
        const acc = webviewAccByWcId.get(ev.sender?.id);
        if (!acc) return;
        servers.get(acc)?.instance?.controller?.triggerAction?.('manual-input');
    });

    // Comando de equipe que o jogo mandou sozinho (você mexeu na equipe dentro dele): vai para a Atividade.
    ipcMain.on('hub:webview-game-cmd', (ev, info) => {
        const acc = webviewAccByWcId.get(ev.sender?.id);
        if (!acc || !info || typeof info.t !== 'string') return;
        servers.get(acc)?.instance?.controller?.triggerAction?.('game-cmd-seen', { t: info.t, keys: String(info.keys || '') });
    });

    const rendererUrl = pathToFileURL(join(HERE, 'renderer.html')).href;
    const ownsJornada = (event) => mainWindow && !mainWindow.isDestroyed()
        && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame
        && event.senderFrame?.url === rendererUrl;
    ipcMain.handle('hub:jornada-get', (event) => ownsJornada(event) ? jornadaPilot?.get() ?? null : null);
    ipcMain.handle('hub:jornada-link', (event, connection) => ownsJornada(event) ? jornadaPilot?.connect(connection) ?? null : null);
    ipcMain.handle('hub:jornada-refresh', (event) => ownsJornada(event) ? jornadaPilot?.refresh() ?? null : null);
    ipcMain.handle('hub:jornada-unlink', (event) => ownsJornada(event) ? jornadaPilot?.unlink() ?? null : null);
    ipcMain.handle('hub:get-all-snapshots', (_ev, opts = {}) => {
        const snaps = getAllSnapshots(opts || {});
        // Só o Hub principal pede `dedupe`: manda o que já tem e recebe de volta só o que mudou.
        if (opts?.dedupe !== true) return snaps;
        const { payload, shippedBytes, fullBytes } = shipSnapshots(snaps, opts.have);
        perf.recordShipped(shippedBytes, fullBytes);
        return payload;
    });
    ipcMain.handle('hub:get-perf', () => perf.read());
    ipcMain.handle('hub:inspect-shiny', async (_ev, { account, entry } = {}) => {
        // O shiny pode ser de qualquer conta do Hub: a que tem o Pokémon responde; senão, a conta ativa.
        let fallback = null;
        for (const acc of ACCOUNT_IDS) {
            const ctrl = servers.get(acc)?.instance?.controller;
            if (!ctrl?.inspectShiny) continue;
            try {
                const res = await ctrl.inspectShiny(entry || {});
                if (res?.found) return res;
                if (res?.mine || (!fallback && acc === Number(account))) fallback = res;
            } catch { /* conta sem estado ainda */ }
        }
        // Não é de nenhuma conta: pede a ficha ao servidor pela conta ativa e, se ela estiver fora, pelas outras.
        if (entry?.pokemonId) {
            const order = [Number(account), ...ACCOUNT_IDS.filter((a) => a !== Number(account))];
            for (const acc of order) {
                const ctrl = servers.get(acc)?.instance?.controller;
                if (!ctrl?.inspectShiny) continue;
                try {
                    const res = await ctrl.inspectShiny(entry, { fetchRemote: true });
                    if (res?.found) return res;
                    if (!fallback || acc === Number(account)) fallback = res;
                } catch { /* conta sem conexão */ }
            }
        }
        return fallback;
    });
    ipcMain.handle('hub:get-advisor', (_ev, { account } = {}) => servers.get(Number(account))?.instance?.controller?.getAdvisor?.() || null);
    ipcMain.handle('hub:auto-col-preview', (_ev, { account, rule } = {}) => servers.get(Number(account))?.instance?.controller?.previewAutoCollection(rule) ?? null);

    ipcMain.handle('hub:get-hunts', (_ev, { account } = {}) => {
        const preferred = servers.get(Number(account));
        const preferredList = preferred?.instance?.controller?.getHunts?.() || [];
        if (preferredList.length > 0) return preferredList;
        for (const entry of servers.values()) {
            const list = entry.instance?.controller?.getHunts?.() || [];
            if (list.length > 0) return list;
        }
        return [];
    });

    ipcMain.handle('hub:get-sniper-catalogs', (_ev, { account } = {}) => servers.get(Number(account))?.instance?.controller?.getSniperCatalogs?.() || null);

    ipcMain.handle('hub:get-webview-preload', () => pathToFileURL(join(HERE, 'webview-preload.cjs')).href);

    // Caixa de Pokémon e quantos golpes cada um precisa na hunt atual (montar equipe no Assistente).
    ipcMain.handle('hub:pokemon-box', (_ev, { account } = {}) => {
        const ctrl = servers.get(Number(account))?.instance?.controller;
        if (!ctrl || typeof ctrl.getPokemonBox !== 'function') return { ok: false, error: 'Conta não iniciada.' };
        try {
            const fit = ctrl.getTeamFit?.() || { hunt: null, byId: {} };
            const pokemons = ctrl.getPokemonBox();
            // Vagas do time: 5, ou mais se o jogo já mostrar uma vaga além da 5ª.
            const teamMax = Math.min(6, Math.max(5, ...pokemons.filter((p) => p.slot != null).map((p) => Number(p.slot) + 1)));
            return { ok: true, pokemons, fit, teamMax };
        } catch (err) {
            return { ok: false, error: err?.message || String(err) };
        }
    });

    ipcMain.handle('hub:team-status', (_ev, { account, desired } = {}) => {
        const ctrl = servers.get(Number(account))?.instance?.controller;
        if (!ctrl) return { ok: false, error: 'Conta não iniciada.' };
        return { ok: true, applied: Boolean(ctrl.isTeamApplied?.(desired)), job: ctrl.getTeamApplyStatus?.() || null };
    });

    ipcMain.handle('hub:action', async (_ev, { account, action, payload = {}, snapshotScope } = {}) => {
        const acc = Number(account);
        const entry = servers.get(acc);
        if (!entry) return { ok: false, error: `Conta ${acc} nao inicializada.` };
        const { controller, port, token: apiToken } = entry.instance;
        const snapshotsAfterAction = () => getAllSnapshots({
            activeAccount: snapshotScope?.activeAccount ?? acc,
            settingsAccount: snapshotScope?.settingsAccount,
            liteOnly: snapshotScope?.liteOnly === true,
        });
        const act = String(action || '');
        let ok = true;

        if (act === 'team-apply' && typeof controller.applyTeam === 'function') {
            // Começa a troca e responde na hora; o fim (deu certo / o jogo recusou / sem resposta) sai em hub:team-status.
            const res = controller.applyTeam(payload?.desired) || {};
            return { ok: Boolean(res.ok), error: res.ok ? undefined : (res.error || 'Não consegui trocar a equipe.'), job: res.job || null };
        }
        if (act === 'start' || act === 'reconnect') {
            if (entry.attached) {
                entry.attached.onDetach();
                entry.attached = null;
            }
            ok = Boolean(controller.reconnect());
        } else if (act === 'pause') {
            controller.pause();
        } else if (act === 'set-hunt') {
            ok = controller.setHunt(payload.slug);
        } else if (act === 'go-center') {
            ok = controller.triggerAction('go-center');
        } else if (act === 'cancel-pending-hunt') {
            ok = controller.triggerAction('cancel-pending-hunt');
        } else if (act === 'set-config') {
            controller.updateConfig(payload.config || payload);
        } else if (act === 'restock-now') {
            ok = controller.triggerAction('restock');
        } else if (act === 'claim-pass') {
            ok = controller.triggerAction('pass');
        } else if (act === 'roll-prey') {
            ok = controller.triggerAction('prey');
        } else if (act === 'heal-now') {
            ok = controller.triggerAction('heal');
        } else if (act === 'reload-session') {
            ok = controller.triggerAction('reload-session');
        } else if (act === 'sign-out') {
            // Sai da conta desta vaga: para o bot, apaga a sessão e o login guardado no jogo embutido.
            const nick = controller.getSnapshot?.({ lite: true })?.session?.nick || '';
            pendingAutofill.delete(acc);
            ok = Boolean(controller.triggerAction('sign-out'));
            try {
                const ses = session.fromPartition(`persist:conta${acc}`);
                await ses.clearStorageData();
            } catch { /* sem dados para limpar */ }
            if (payload?.forgetNick && nick) forgetNick(DATA_ROOT, nick);
        } else if (act === 'cancel-login') {
            ok = controller.triggerAction('cancel-login');
        } else if (act === 'run-lives') {
            ok = controller.triggerAction('run-lives');
        } else if (act === 'refresh-lives') {
            ok = controller.triggerAction('refresh-lives');
        } else if (act === 'reset-stats') {
            ok = controller.triggerAction('reset-stats');
        } else if (act === 'refresh-topcatch') {
            ok = controller.triggerAction('refresh-topcatch');
        } else if (act === 'login-twitch') {
            ok = controller.startLogin('twitch', { interactive: payload.interactive === true });
        } else if (act === 'login-kick') {
            ok = controller.startLogin('kick', { interactive: payload.interactive === true });
        } else if (act === 'login-pokeidle') {
            ok = controller.startLogin('pokeidle', { interactive: payload.interactive === true });
        } else if (act === 'open-lives') {
            ok = await controller.openLives(payload.url);
        } else if (act === 'open-live-chat') {
            ok = typeof payload.url === 'string' && await controller.openLives(payload.url, { chatOnly: true });
        } else if (act === 'open-vote') {
            ok = await controller.openVote();
        } else if (act === 'open-vote-embedded') {
            ok = await openEmbeddedVotePopup(acc);
        } else if (act === 'open-twitch-chest-embedded') {
            ok = await openEmbeddedTwitchChestPopup(acc, payload.channel);
        } else if (act === 'claim-twitch-chest') {
            const res = await claimTwitchChestFromHud(acc, payload.channel);
            const snapshots = snapshotsAfterAction();
            refreshTrayMenu(snapshots);
            return { ...res, snapshots };
        } else if (act === 'refresh-vote') {
            await controller.refreshVoteStatus({ force: true });
            ok = true;
        } else if (act === 'open-extensions') {
            ok = await controller.openPanel(port, { extensions: true });
        } else if (act === 'open-panel') {
            ok = await controller.openPanel(port, { token: apiToken });
        } else if (act === 'open-game') {
            ok = await controller.openGame();
        } else if (act === 'import-session') {
            const imported = controller.importSession(payload || {});
            if (!imported?.ok) {
                return { ok: false, error: imported?.error || 'Sessão inválida', snapshots: snapshotsAfterAction() };
            }
            ok = true;
        } else if (act === 'import-live-tokens') {
            const imported = controller.importLiveTokens(payload || {});
            if (!imported?.ok) {
                return { ok: false, error: imported?.error || 'Tokens inválidos', snapshots: snapshotsAfterAction() };
            }
            ok = true;
        } else if (act === 'clear-webview-data') {
            const ses = session.fromPartition(`persist:conta${acc}`);
            await ses.clearStorageData();
            await ses.clearCache();
            ok = true;
        } else if (DIRECT_CONTROLLER_ACTIONS.has(act)) {
            ok = Boolean(controller.triggerAction(act, payload));
        } else {
            return { ok: false, error: `Acao desconhecida: ${act}` };
        }

        const snapshots = snapshotsAfterAction();
        refreshTrayMenu(snapshots);
        return { ok, snapshots };
    });

    ipcMain.handle('hub:webview-attach', (_ev, { account } = {}) => {
        const acc = Number(account);
        const entry = servers.get(acc);
        if (!entry) return { ok: false, error: 'Conta invalida.' };

        const { controller } = entry.instance;
        const seedSession = controller.getRawSession();
        const bridgeId = nextBridgeId++;

        const bridge = {
            isReady: () => Boolean(entry.attached && entry.attached.bridgeId === bridgeId && mainWindow && !mainWindow.isDestroyed()),
            send: (frame) => {
                if (!bridge.isReady()) return false;
                const rawJson = JSON.stringify(frame);
                const wc = webviewContentsByAcc.get(acc);
                if (wc && !wc.isDestroyed()) {
                    wc.send('pb-direct-ws-send', rawJson);
                    return true;
                }
                mainWindow.webContents.send('hub:webview-send', { account: acc, rawJson });
                return true;
            },
            readHuntGuide: (metric) => new Promise((resolveQuery) => {
                if (!bridge.isReady()) {
                    resolveQuery(null);
                    return;
                }
                const qid = nextHuntQueryId++;
                const timer = setTimeout(() => {
                    pendingHuntQueries.delete(qid);
                    resolveQuery(null);
                }, 4000);
                pendingHuntQueries.set(qid, (val) => {
                    clearTimeout(timer);
                    resolveQuery(val ?? null);
                });
                const wc = webviewContentsByAcc.get(acc);
                if (wc && !wc.isDestroyed()) {
                    wc.send('pb-direct-read-hunt', { metric, queryId: qid });
                } else {
                    mainWindow.webContents.send('hub:webview-read-hunt', { account: acc, metric, queryId: qid });
                }
            }),
            close: () => {
                if (entry.attached?.bridgeId === bridgeId) {
                    entry.attached = null;
                }
            },
        };

        const hooks = controller.attachExternalBridge(bridge, { waitForWelcome: true });
        entry.attached = { bridgeId, ...hooks };
        refreshTrayMenu();
        return { ok: true, bridgeId, seedSession };
    });

    ipcMain.handle('hub:webview-detach', (_ev, { account, startHeadless = false, snapshotScope } = {}) => {
        const acc = Number(account);
        const entry = servers.get(acc);
        if (!entry) return { ok: false };
        if (startHeadless && !entry.instance.controller.getRawSession()) {
            return { ok: false, error: 'Entre no jogo para salvar a sessão antes de ir para o Headless.' };
        }
        if (entry.attached) {
            const { onDetach } = entry.attached;
            entry.attached = null;
            onDetach();
        }
        const headlessStarted = startHeadless ? entry.instance.controller.start() !== false : false;
        const snapshots = getAllSnapshots({
            activeAccount: snapshotScope?.activeAccount ?? acc,
            settingsAccount: snapshotScope?.settingsAccount,
            liteOnly: snapshotScope?.liteOnly === true,
        });
        refreshTrayMenu(snapshots);
        return { ok: true, snapshots, headlessStarted };
    });

    ipcMain.on('hub:webview-ws-frame', (_ev, { account, raw } = {}) => {
        const entry = servers.get(Number(account));
        if (entry?.attached?.onFrame && typeof raw === 'string') {
            perf.recordWsFrame();
            entry.attached.onFrame(raw);
        }
    });

    ipcMain.on('hub:webview-direct-ws-frame', (ev, raw) => {
        const acc = webviewAccByWcId.get(ev.sender?.id);
        if (!acc || typeof raw !== 'string') return;
        perf.recordWsFrame();
        const entry = servers.get(acc);
        if (entry?.attached?.onFrame) entry.attached.onFrame(raw);
    });

    ipcMain.on('hub:webview-session', (_ev, { account, session: rawSess } = {}) => {
        const entry = servers.get(Number(account));
        if (entry && rawSess) {
            entry.instance.controller.syncWebviewSession(rawSess);
        }
    });

    ipcMain.on('hub:webview-direct-session', (ev, rawSess) => {
        const acc = webviewAccByWcId.get(ev.sender?.id);
        if (!acc || !rawSess) return;
        servers.get(acc)?.instance?.controller?.syncWebviewSession?.(rawSess);
    });

    ipcMain.on('hub:webview-visibility', (_ev, { accounts } = {}) => {
        visibleWebviewAccounts = new Set((Array.isArray(accounts) ? accounts : []).map(Number).filter((a) => ACCOUNT_IDS.includes(a)));
        syncWebviewThrottling();
    });

    ipcMain.on('hub:webview-hunt-result', (_ev, { queryId, result } = {}) => {
        const resolver = pendingHuntQueries.get(queryId);
        if (resolver) {
            pendingHuntQueries.delete(queryId);
            resolver(result ?? null);
        }
    });

    ipcMain.handle('hub:window-minimize-tray', () => {
        if (mainWindow && !mainWindow.isDestroyed() && tray) {
            mainWindow.hide();
            return true;
        }
        mainWindow?.minimize();
        return false;
    });

    ipcMain.handle('hub:awake-set', (_ev, enabled) => {
        if (enabled && awakeId === null) {
            awakeId = powerSaveBlocker.start('prevent-app-suspension');
        } else if (!enabled && awakeId !== null) {
            powerSaveBlocker.stop(awakeId);
            awakeId = null;
        }
        return awakeId !== null;
    });

    ipcMain.handle('hub:mintray-set', (_ev, enabled) => {
        minToTray = Boolean(enabled);
        return minToTray;
    });

    ipcMain.handle('hub:popout', (_ev, { panel, account } = {}) => openPopout(String(panel || ''), account));
    ipcMain.handle('hub:minihud-toggle', (_ev, force) => toggleMiniHud(typeof force === 'boolean' ? force : null));
    ipcMain.handle('hub:minihud-state', () => Boolean(miniHudWindow));
    ipcMain.handle('hub:minihud-close', () => toggleMiniHud(false));
    ipcMain.handle('hub:show-main', (_ev, account) => {
        showMainWindow(ACCOUNT_IDS.includes(Number(account)) ? Number(account) : null);
        return true;
    });
    ipcMain.handle('hub:sound-get', () => publicSoundCfg());
    ipcMain.handle('hub:sound-set', (_ev, patch = {}) => {
        if (typeof patch.enabled === 'boolean') soundCfg.enabled = patch.enabled;
        if (patch.volume != null && Number.isFinite(Number(patch.volume))) soundCfg.volume = Math.min(1, Math.max(0, Number(patch.volume)));
        if (patch.event && SOUND_EVENTS.includes(patch.event) && typeof patch.eventEnabled === 'boolean') {
            soundCfg.events[patch.event] = { ...(soundCfg.events[patch.event] || {}), enabled: patch.eventEnabled };
        }
        if (patch.event && SOUND_EVENTS.includes(patch.event) && patch.eventVolume != null && Number.isFinite(Number(patch.eventVolume))) {
            soundCfg.events[patch.event] = {
                ...(soundCfg.events[patch.event] || {}),
                volume: Math.min(1, Math.max(0, Number(patch.eventVolume))),
            };
        }
        if (patch.event && SOUND_EVENTS.includes(patch.event) && ['toast', 'os', 'bell'].includes(patch.channel) && typeof patch.value === 'boolean') {
            soundCfg.events[patch.event] = { ...(soundCfg.events[patch.event] || {}), [patch.channel]: patch.value };
        }
        saveSoundCfg();
        broadcastSoundCfg(null);
        return publicSoundCfg();
    });
    ipcMain.handle('hub:sound-link', async (_ev, { event, url } = {}) => {
        const res = await setSoundFromLink(String(event || ''), String(url || ''));
        if (res?.ok) broadcastSoundCfg(String(event || ''));
        return res;
    });
    ipcMain.handle('hub:sound-reset', (_ev, { event } = {}) => {
        if (SOUND_EVENTS.includes(event)) {
            removeSoundFile(soundCfg.events[event]?.file);
            const prev = soundCfg.events[event] || {};
            soundCfg.events[event] = { ...defaultSoundCfg().events[event], enabled: prev.enabled !== false, toast: prev.toast !== false, os: prev.os !== false, bell: prev.bell !== false };
            saveSoundCfg();
            broadcastSoundCfg(event);
        }
        return publicSoundCfg();
    });
    ipcMain.handle('hub:sound-data', (_ev, { event } = {}) => soundDataUrl(String(event || '')));

    // Abre o .bat de recuperação (importa as sessões do PokeIdleMulti/IdleDeck/PokeGrid). Ele fecha o Nexo,
    // grava na pasta de dados e oferece reabrir.
    ipcMain.handle('hub:recover-sessions', async () => {
        const bat = join(ROOT, 'Recuperar Sessoes Assistente Idle.bat');
        if (!existsSync(bat)) return { ok: false, error: 'O arquivo "Recuperar Sessoes Assistente Idle.bat" não está na pasta do app.' };
        const err = await shell.openPath(bat);
        return err ? { ok: false, error: err } : { ok: true };
    });
    ipcMain.handle('hub:update-get-state', () => updateState);
    ipcMain.handle('hub:update-check', () => runManualUpdateCheck());
    ipcMain.handle('hub:update-install', () => runUpdateInstall());
    ipcMain.handle('hub:update-git-auto', (_ev, enabled) => {
        if (!updateState.gitChannel) return updateState;
        return patchUpdateState({ gitAuto: setGitAutoUpdateEnabled(ROOT, enabled) });
    });
    ipcMain.handle('hub:mainsync-set', async (_ev, enabled) => {
        const on = setMainSyncEnabled(ROOT, enabled === true);
        patchUpdateState({ mainSyncEnabled: on, mainReady: on ? mainReadyFromState() : null, mainBlocked: '' });
        if (on) void runMainSync();
        return updateState;
    });

    ipcMain.handle('hub:open-external', async (_ev, url, account = 1) => {
        try {
            const parsed = new URL(String(url));
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                const isLiveHost = /(?:^|\.)(?:twitch\.tv|kick\.com)$/i.test(parsed.hostname);
                const ctrl = servers.get(Number(account) || 1)?.instance?.controller;
                if (ctrl?.openExternalUrl) {
                    const opened = await ctrl.openExternalUrl(parsed.toString(), { forLives: isLiveHost }).catch(() => false);
                    if (opened) return true;
                }
                return shell.openExternal(parsed.toString()).then(() => true).catch(() => false);
            }
        } catch {
            // URL invalida
        }
        return false;
    });

    ipcMain.handle('hub:mobile-sync-state', () => getMobileSyncState());

    ipcMain.handle('hub:mobile-sync-start', async () => {
        try {
            await startPcMobileSyncServer({ lan: true });
            writeMobileSyncPrefs({ enabled: true });
            return { ok: true, state: getMobileSyncState() };
        } catch (err) {
            return { ok: false, error: err?.message || 'Falha ao iniciar servidor Celular.', state: getMobileSyncState() };
        }
    });

    ipcMain.handle('hub:mobile-sync-stop', async () => {
        // Desliga só a rede de casa: se o PC está na conta GengarBot, o app continua achando ele pelo servidor.
        if (loadRelayConfig(DATA_ROOT)) await startPcMobileSyncServer({ lan: false });
        else await stopPcMobileSyncServer();
        writeMobileSyncPrefs({ enabled: false });
        return { ok: true, state: getMobileSyncState() };
    });

    // Ligar este PC à conta GengarBot (servidor): o código vem de /conta ou do app. Liga o painel local junto.
    ipcMain.handle('hub:relay-pair', async (_ev, { code } = {}) => {
        try {
            const srv = await startPcMobileSyncServer();
            await srv.relayPair(code);
            return { ok: true, state: getMobileSyncState() };
        } catch (err) {
            return { ok: false, error: err?.message || 'Não foi possível conectar ao servidor.', state: getMobileSyncState() };
        }
    });

    // Entrar ou criar a conta GengarBot neste PC (sem código, sem Tailscale). O farm não para.
    ipcMain.handle('hub:relay-login', async (_ev, { email, senha, criar, nova } = {}) => {
        try {
            const srv = await startPcMobileSyncServer();
            await srv.relayLogin(String(email || ''), String(senha || ''), { criar: Boolean(criar), nova: String(nova || '') });
            return { ok: true, state: getMobileSyncState() };
        } catch (err) {
            if (!loadRelayConfig(DATA_ROOT) && !mobileSyncLan) await stopPcMobileSyncServer().catch(() => {});
            return { ok: false, error: err?.message || 'Não foi possível entrar.', trocarSenha: err?.code === 'trocar_senha', state: getMobileSyncState() };
        }
    });

    ipcMain.handle('hub:relay-forgot', async (_ev, { email } = {}) => {
        try {
            await requestPasswordReset({ email: String(email || ''), fetchImpl: (u, o) => net.fetch(u, o) });
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err?.message || 'Não foi possível pedir o link.' };
        }
    });

    ipcMain.handle('hub:relay-unpair', async () => {
        try {
            await mobileSyncServer?.relayUnpair();
            if (!mobileSyncLan) await stopPcMobileSyncServer();
            return { ok: true, state: getMobileSyncState() };
        } catch (err) {
            return { ok: false, error: err?.message || 'Falha ao desconectar.', state: getMobileSyncState() };
        }
    });

    ipcMain.handle('hub:mobile-sync-regen-pin', () => {
        mobileSyncServer?.regenerateCredentials();
        return { ok: true, state: getMobileSyncState() };
    });

    ipcMain.handle('hub:mobile-sync-export', async (_ev, { pauseSource = false, accounts = ACCOUNT_IDS } = {}) => {
        const targetAccounts = Array.isArray(accounts) && accounts.length ? accounts.map(Number) : ACCOUNT_IDS;
        if (pauseSource) {
            await releaseAccountsForMobileHandoff(targetAccounts, { pauseHeadless: true });
        }
        const bundle = exportSyncBundle(getControllersMap(), { source: 'pc', accounts: targetAccounts });
        return {
            ok: true,
            json: JSON.stringify(bundle, null, 2),
            bundle,
            snapshots: getAllSnapshots(),
        };
    });

    ipcMain.handle('hub:mobile-sync-import', async (_ev, { json, bundle, autoStart = false, overwriteConfig = true } = {}) => {
        let parsed = bundle;
        if (!parsed && typeof json === 'string') {
            const trimmed = json.trim();
            if (!trimmed) {
                return { ok: false, error: 'Cole o JSON exportado do celular antes de importar.', snapshots: getAllSnapshots() };
            }
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                return { ok: false, error: 'JSON invalido. Verifique o texto colado.', snapshots: getAllSnapshots() };
            }
        }
        const res = importSyncBundle(getControllersMap(), parsed, {
            overwriteConfig: overwriteConfig !== false,
            autoStart: autoStart === true,
            log: (msg) => console.log('[mobile-sync]', msg),
        });
        refreshTrayMenu();
        return { ...res, snapshots: getAllSnapshots() };
    });
}

async function createMainWindow() {
    const icon = getAppIcon();
    mainWindow = new BrowserWindow({
        width: 1480,
        height: 880,
        minWidth: 1020,
        minHeight: 680,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#080d17', // igual ao --bg do tema padrão: sem flash de outra cor ao abrir
        title: `Assistente Idle v${installedVersion}`,
        ...(icon ? { icon } : {}),
        webPreferences: {
            webviewTag: true,
            preload: join(HERE, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            // Mantem o renderer ativo para tocar alertas sonoros mesmo minimizado na bandeja ou atras do jogo
            backgroundThrottling: false,
            // o alerta sonoro precisa tocar com o Hub minimizado, sem clique antes
            autoplayPolicy: 'no-user-gesture-required',
        },
    });

    mainWindow.once('ready-to-show', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.show();
    });

    mainWindow.on('minimize', () => {
        if (minToTray && tray) {
            mainWindow.hide();
        }
    });

    // Com backgroundThrottling desligado (alertas sonoros), a página nunca fica "hidden": avisa o
    // renderer quando a janela sai da tela, para ele desenhar menos sem parar os alertas.
    const sendHubVisibility = () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const onScreen = mainWindow.isVisible() && !mainWindow.isMinimized();
        hubWindowVisible = onScreen;
        syncWebviewThrottling();
        mainWindow.webContents.send('hub:visibility', onScreen);
    };
    for (const ev of ['minimize', 'restore', 'hide', 'show']) mainWindow.on(ev, sendHubVisibility);

    mainWindow.on('close', () => {
        isQuitting = true;
        closeExtraWindows();
    });

    // Janela que ficou em branco (a página travou, fechou ou não carregou): recarrega sozinha.
    const win = mainWindow;
    // No máximo 3 recargas a cada 10 min (antes eram 3 na vida toda do app: depois de dias aberto a tela ficava em branco).
    const reloadTimes = [];
    const reloadBlank = (why) => {
        const t = Date.now();
        while (reloadTimes.length && t - reloadTimes[0] > 10 * 60_000) reloadTimes.shift();
        if (isQuitting || win.isDestroyed() || reloadTimes.length >= 3) return;
        reloadTimes.push(t);
        console.warn(`[janela] Recarregando a tela (${why}).`);
        setTimeout(() => {
            if (!win.isDestroyed()) win.loadFile(join(HERE, 'renderer.html')).catch(() => {});
        }, 800);
    };
    win.webContents.on('render-process-gone', (_ev, details) => reloadBlank(`processo da tela: ${details?.reason || 'fechou'}`));
    win.webContents.on('did-fail-load', (_ev, code, desc, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) reloadBlank(`não carregou: ${desc || code}`);
    });
    win.on('unresponsive', () => console.warn('[janela] A tela parou de responder.'));

    await mainWindow.loadFile(join(HERE, 'renderer.html')).catch((err) => {
        console.warn('[janela] Falha ao abrir a tela:', err?.message || err);
    });
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        mainWindow.show();
    }
}

app.on('second-instance', () => {
    showMainWindow();
});

let cleanedUp = false;
app.on('before-quit', (ev) => {
    isQuitting = true;
    if (cleanedUp) return;
    ev.preventDefault();
    cleanedUp = true;
    if (jornadaTimer) clearInterval(jornadaTimer);
    jornadaPilot?.close();
    if (awakeId !== null) {
        try { powerSaveBlocker.stop(awakeId); } catch { /* ignore */ }
        awakeId = null;
    }
    stopLiveWatchJobs();
    stopSoundWatcher();
    closeExtraWindows();
    const closing = [...servers.values()].map((entry) => entry.instance.close().catch(() => {}));
    servers.clear();
    if (mobileSyncServer) {
        const syncSrv = mobileSyncServer;
        mobileSyncServer = null;
        closing.push(syncSrv.close().catch(() => {}));
    }
    for (const popup of actionPopups.values()) {
        try { if (!popup.isDestroyed()) popup.destroy(); } catch { /* ignore */ }
    }
    actionPopups.clear();
    if (updateBootTimer) clearTimeout(updateBootTimer);
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    if (mainSyncTimer) clearInterval(mainSyncTimer);
    avisosAbort?.abort();
    try { sharedHuntGuide?.dispose?.(); } catch { /* ignore */ }
    Promise.allSettled(closing).finally(() => app.exit(0));
});

app.on('window-all-closed', () => {
    if (isQuitting) app.quit();
});

registerWebviewSecurity();
registerIpcHandlers();

app.whenReady().then(async () => {
    // Clone do git com "Atualizar sozinho": pega as mudanças do GitHub antes de abrir as contas (até 20 s).
    if (AUTO_UPDATES_DISABLED && updateState.gitChannel && updateState.gitAuto) {
        try {
            const st = await Promise.race([checkGitUpdate({ rootDir: ROOT, timeoutMs: 15_000 }), new Promise((r) => setTimeout(() => r(null), 20_000))]);
            if (st?.ok && st.behind > 0 && !st.dirty && st.ahead === 0) {
                const res = await applyGitUpdate({ rootDir: ROOT });
                if (res.ok && !res.upToDate) {
                    try {
                        writeFileSync(UPDATE_MARKER_PATH, JSON.stringify({ from: installedVersion, to: installedVersion, channel: 'main', at: Date.now() }), 'utf8');
                    } catch { /* sem marcador segue igual */ }
                    app.relaunch();
                    isQuitting = true;
                    app.quit();
                    return;
                }
            }
        } catch { /* abre normal */ }
    }
    // Fica igual ao main antes de abrir as contas (assim ninguém cai no meio do farm).
    if (await bootMainSync()) return;
    updateState.mainReady = mainReadyFromState();
    await Promise.all(ACCOUNT_IDS.map((acc) => startAccountServer(acc)));
    resumeAccountsAfterAutoUpdate();
    // Liga sozinho: rede de casa se a pessoa ligou antes; senão, só a conta GengarBot se este PC já entrou nela.
    if (readMobileSyncPrefs().enabled || loadRelayConfig(DATA_ROOT)) {
        void startPcMobileSyncServer({ lan: readMobileSyncPrefs().enabled }).catch((err) => {
            console.warn('[mobile-sync] Falha ao iniciar servidor LAN:', err?.message || err);
        });
    }
    await loadHuntExtensionIntoPartitions();
    // Garante o /hunt mesmo para quem nunca instalou a extensão no navegador (roda em segundo plano).
    void syncHuntExtension();
    setInterval(() => void syncHuntExtension(), 6 * 3600_000).unref?.();
    await createMainWindow();
    startJornadaPilot();
    setupTray();
    startAutoChestWatcher();
    startLiveWatchManager();
    startSoundWatcher();
    const warmTimer = setTimeout(() => warmDefaultSounds(), 1500);
    warmTimer.unref?.();
    updateBootTimer = setTimeout(() => {
        updateBootTimer = null;
        void runUpdateCheck();
    }, 6000);
    updateBootTimer.unref?.();
    updateCheckTimer = setInterval(() => {
        if (AUTO_UPDATES_DISABLED && updateState.gitChannel && updateState.gitAuto) void runGitAutoCycle();
        else void runUpdateCheck();
    }, UPDATE_CHECK_INTERVAL_MS);
    updateCheckTimer.unref?.();
    mainSyncTimer = setInterval(() => void runMainAutoCycle(), MAIN_SYNC_INTERVAL_MS);
    mainSyncTimer.unref?.();
    const avisosBoot = setTimeout(() => startAvisos(), 4000);
    avisosBoot.unref?.();
}).catch((err) => {
    console.error('[Assistente Idle] Falha ao iniciar:', err);
    isQuitting = true;
    app.quit();
});
