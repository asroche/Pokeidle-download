// Modo Ultra-Eco: roda as 4 contas em 1 unico processo Node (~60 MB RAM, zero Chromium/Electron/GPU).
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareDataRoot } from './data-dir.mjs';
import { startGuiServer } from './gui-server.mjs';
import { createHeadlessHuntGuideEvaluator } from './hunt-guide.mjs';
import { ACCOUNT_IDS, registerNick, sanitizeAccountIds } from './account-limit.mjs';
import { createMobileSyncServer } from './mobile-sync.mjs';
import { createNotifier, formatDailyReport, loadAlertConfig, shouldSendDailyReport } from './notifier.mjs';

/**
 * Inicia todas as contas configuradas em um unico processo Node compartilhando o motor /hunt headless.
 * @param {object} [options] Opcoes de diretorio raiz, contas, portas e logger.
 * @returns {Promise<{ accounts: Map<number, object>, close: () => Promise<void> }>} Instancia do daemon.
 */
export async function startMultiAccountDaemon(options = {}) {
    const rootDir = resolve(options.rootDir || process.cwd());
    // Nunca mais de 4 slots (Termos, seção 5). Slot fora de 1..4 lança erro em vez de virar 5ª conta.
    const accountIds = sanitizeAccountIds(options.accountIds, ACCOUNT_IDS);
    const basePort = Number.isInteger(options.basePort) ? options.basePort : 17890;
    const useRandomPort = options.port === 0;
    const autoStart = options.autoStart !== false;
    const logger = options.log || ((msg) => console.log(msg));
    const sharedHuntGuide = options.headlessHuntGuide !== undefined
        ? options.headlessHuntGuide
        : createHeadlessHuntGuideEvaluator({ cwd: rootDir });

    const accounts = new Map();
    // Alertas no Discord/Telegram (configurados em .pokebot-alertas.json na pasta de dados).
    const alertConfig = options.alertConfig || loadAlertConfig(rootDir);
    const notifier = options.notifier || createNotifier(alertConfig, { log: logger });

    for (const acc of accountIds) {
        const isPrimary = acc === 1;
        const cwd = isPrimary ? rootDir : resolve(rootDir, '.pokebot-accounts', String(acc));
        const port = useRandomPort ? 0 : (basePort + (acc - 1));
        const opts = {
            port,
            host: '127.0.0.1',
            cwd,
            useExistingBrowser: options.useExistingBrowser !== undefined ? Boolean(options.useExistingBrowser) : isPrimary,
            enableBrowserProfilePicker: options.enableBrowserProfilePicker !== undefined ? Boolean(options.enableBrowserProfilePicker) : true,
            disableBrowserProfileSync: options.disableBrowserProfileSync === true,
            useEmbeddedBrowser: false,
            isolatedAccount: !isPrimary,
            autoStart: false,
            autoLoginOnMissingSession: options.autoLoginOnMissingSession !== undefined ? Boolean(options.autoLoginOnMissingSession) : false,
            headlessHuntGuide: sharedHuntGuide,
            notifier,
            alertLabel: `Conta ${acc}`,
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

        const rawSess = instance.controller.getRawSession();
        const hasSession = Boolean(rawSess?.token && rawSess?.nick);
        // Um 5º nick diferente nesta pasta de dados fica bloqueado: nao inicia o farm.
        const limit = hasSession ? registerNick(rootDir, rawSess.nick) : { ok: true };
        const blocked = !limit.ok;
        if (autoStart && hasSession && !blocked) {
            instance.controller.start();
        }
        accounts.set(acc, { account: acc, instance, port: instance.port, hasSession, blocked, nick: rawSess?.nick || null });
        const status = blocked
            ? 'BLOQUEADA (limite de 4 contas por pessoa)'
            : (hasSession && autoStart ? 'FARMANDO' : 'STANDBY');
        logger(
            `[Assistente Idle Eco] Conta ${acc} (${rawSess?.nick || 'sem sessao'}): ` +
            `${status} · ${instance.panelUrl}`
        );
    }

    // Relatorio diario, uma vez por dia na hora configurada.
    let lastReportDay = null;
    const reportTimer = notifier.enabled && alertConfig.relatorioDiarioHora !== null
        ? setInterval(() => {
            const day = shouldSendDailyReport(alertConfig.relatorioDiarioHora, lastReportDay);
            if (!day) return;
            lastReportDay = day;
            const entries = [...accounts.values()].map((entry) => ({
                account: entry.account,
                nick: entry.nick,
                stats: entry.instance.controller.getSnapshot({ lite: true, includeHunts: false, includeCatalogs: false })?.stats,
            }));
            notifier.notify('', formatDailyReport(entries));
        }, 60_000)
        : null;
    reportTimer?.unref?.();
    if (notifier.enabled) logger('[Alertas] Discord/Telegram ligado.');

    const close = async () => {
        if (reportTimer) clearInterval(reportTimer);
        const closing = [...accounts.values()].map((entry) => entry.instance.close().catch(() => {}));
        accounts.clear();
        await Promise.allSettled(closing);
        if (options.headlessHuntGuide === undefined) {
            try { sharedHuntGuide?.dispose?.(); } catch { /* ignore */ }
        }
    };

    return { accounts, close };
}

const isCliEntry = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCliEntry) {
    // Dados fora da pasta do app (que costuma estar no OneDrive): ver data-dir.mjs.
    const { dataRoot } = prepareDataRoot({
        legacyRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'),
        log: (msg) => console.log(msg),
    });
    const daemon = await startMultiAccountDaemon({ rootDir: dataRoot });
    console.log('[Assistente Idle Eco] 1 unico processo Node ativo. Pressione Ctrl+C para encerrar todas as contas.');

    // --celular: painel no celular pela rede de casa (PIN, só rede local).
    let panel = null;
    if (process.argv.includes('--celular')) {
        const getControllers = () => new Map([...daemon.accounts.values()].map((e) => [e.account, e.instance.controller]));
        const opts = { getControllers, role: 'pc', host: '0.0.0.0', port: 17899, dataRoot, log: (msg) => console.log('[Celular]', msg) };
        try {
            panel = await createMobileSyncServer(opts);
        } catch (err) {
            if (err?.code !== 'EADDRINUSE') throw err;
            panel = await createMobileSyncServer({ ...opts, port: 0 });
        }
        const info = panel.getPairingInfo();
        console.log('');
        console.log('[Celular] Painel ligado. No celular, no mesmo Wi-Fi, abra:');
        for (const url of info.panelUrls.length ? info.panelUrls : [`${info.localUrl}/painel`]) console.log(`           ${url}`);
        console.log(`[Celular] PIN: ${info.pin}`);
        // --entrar EMAIL (senha em GENGARBOT_SENHA) ou --parear CODIGO: liga este PC à conta GengarBot.
        const pairIdx = process.argv.indexOf('--parear');
        const loginIdx = process.argv.indexOf('--entrar');
        if (loginIdx > 0 && process.argv[loginIdx + 1]) {
            try {
                const st = await panel.relayLogin(process.argv[loginIdx + 1], process.env.GENGARBOT_SENHA || '');
                console.log(`[Servidor] PC ligado à conta ${st.email || ''}.`);
            } catch (err) {
                console.log(`[Servidor] ${err?.message || err}`);
            }
        } else if (pairIdx > 0 && process.argv[pairIdx + 1]) {
            try {
                const st = await panel.relayPair(process.argv[pairIdx + 1]);
                console.log(`[Servidor] PC ligado à conta como "${st.name}".`);
            } catch (err) {
                console.log(`[Servidor] ${err?.message || err}`);
            }
        } else if (panel.relayStatus().linked) {
            console.log('[Servidor] Ligado à sua conta GengarBot: o app acha este PC de qualquer lugar.');
        }
        console.log('');
    }

    let exiting = false;
    const shutdown = async () => {
        if (exiting) return;
        exiting = true;
        console.log('\n[Assistente Idle Eco] Encerrando contas...');
        await panel?.close();
        await daemon.close();
        process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
}
