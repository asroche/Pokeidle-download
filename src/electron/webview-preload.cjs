'use strict';
const { ipcRenderer, webFrame } = require('electron');

const MAIN_WORLD_HOOK = `(() => {
    if (window.__pbHubHooked) return;
    window.__pbHubHooked = true;

    const NativeWS = window.WebSocket;
    const isPokeWsUrl = (u) => {
        try {
            return /pokeidle\\.io/i.test(String(u || ''));
        } catch {
            return false;
        }
    };

    window.__pbNeedCampoFeed = true;

    const PB_WS_TYPES = new Set([
        'pong',
        'diaSazonal',
        'garantiaLure',
        'bestiarioDegrau',
        'ginasio',
        'raid',
        'showdown',
        'campeonato',
        'raid.info',
        'raid.fichas',
        'treino',
        'treino.resultado',
        'wiki.economia',
        'guild.bossRaid',
        'guild',
        'csv',
        'csv.dados',
        'csv.pronto',
        'pokemon.evoluir',
        'pokemon.mega',
        'tm.aplicar',
        'pokemon.refinar',
        'pokemon.reduzirNivel',
        'ranking.ficha',
        'shiny.captura',
        'drop.raro',
        'topCatch',
        'ranking',
        'torre',
        'votoCreditado',
        'sessao.renovada',
        'welcome',
        'estado',
        'campo.init',
        'campo',
        'batalha',
        'pvp',
        'market',
        'erro',
        'leilao',
        'leilao.lote',
        'mktSorteio',
        // Só os avisos do servidor e as fixadas do chat (pouco volume) para o Assistente; o chat comum fica no jogo.
        'chat.aviso',
        'chat.fixadas',
        'chat.fixada',
    ]);

    const origSend = NativeWS.prototype.send;
    const bindSocket = (sock) => {
        try {
            if (!sock || sock.__pbBound || !isPokeWsUrl(sock.url)) return;
            sock.__pbBound = true;
            window.__pbGameWs = sock;
            sock.addEventListener('message', (ev) => {
                if (typeof ev.data !== 'string' || !ev.data.startsWith('{')) return;
                const typeMatch = ev.data.match(/"t"\\s*:\\s*"([^"]+)"/);
                if (!typeMatch || !PB_WS_TYPES.has(typeMatch[1])) return;
                window.postMessage({ __pbHub: 'ws-frame', data: ev.data }, '*');
            });
            if (window.__pbNeedCampoFeed !== false && sock.readyState === 1) {
                try {
                    origSend.call(sock, JSON.stringify({ t: 'cliente.economia', ativo: false }));
                } catch {}
            }
        } catch {}
    };

    // Comandos de equipe que o PRÓPRIO jogo manda quando você mexe na equipe dentro dele: o Hub registra
    // o nome do comando e os campos (sem valores) para o bot usar o mesmo formato do jogo.
    const pbSeenCmd = new Set();
    const noteGameCmd = (data) => {
        try {
            if (typeof data !== 'string' || !/"t"\\s*:\\s*"(team|equipe|time|pokemon|box|deposito|caixa)[.\\w]*"/i.test(data)) return;
            const parsed = JSON.parse(data);
            const t = String(parsed?.t || '');
            const keys = Object.keys(parsed || {}).filter((k) => k !== 't').sort().join(',');
            const sig = t + '|' + keys;
            if (!t || pbSeenCmd.has(sig) || pbSeenCmd.size > 40) return;
            pbSeenCmd.add(sig);
            window.postMessage({ __pbHub: 'game-cmd', t, keys }, '*');
        } catch {}
    };

    NativeWS.prototype.send = function (data) {
        bindSocket(this);
        if (isPokeWsUrl(this?.url)) noteGameCmd(data);
        try {
            if (
                window.__pbNeedCampoFeed !== false &&
                isPokeWsUrl(this?.url) &&
                typeof data === 'string' &&
                data.includes('"cliente.economia"') &&
                data.includes('true')
            ) {
                const parsed = JSON.parse(data);
                if (parsed && parsed.t === 'cliente.economia' && parsed.ativo === true) {
                    // Mantem o Modo Economia visual do jogo (canvas desligado / 0% GPU),
                    // mas preserva o feed leve de caidos no servidor para o Auto-Catch lancar Pokebolas.
                    if (!this.__pbEcoNotified) {
                        this.__pbEcoNotified = true;
                        window.postMessage({ __pbHub: 'game-eco-preserved' }, '*');
                    }
                    return origSend.call(this, JSON.stringify({ t: 'cliente.economia', ativo: false }));
                }
            }
        } catch {}
        return origSend.apply(this, arguments);
    };

    window.__pbSetNeedCampoFeed = (need) => {
        const next = Boolean(need);
        const prev = window.__pbNeedCampoFeed !== false;
        window.__pbNeedCampoFeed = next;
        if (next && !prev && window.__pbGameWs && window.__pbGameWs.readyState === 1) {
            try {
                origSend.call(window.__pbGameWs, JSON.stringify({ t: 'cliente.economia', ativo: false }));
            } catch {}
        }
    };

    window.__pbHideMarketLottery = true;
    const applyHideMarketLottery = () => {
        try {
            const hide = window.__pbHideMarketLottery !== false;
            let style = document.getElementById('pb-hide-smk-style');
            if (hide) {
                if (!style) {
                    const parent = document.head || document.documentElement;
                    if (!parent) return;
                    style = document.createElement('style');
                    style.id = 'pb-hide-smk-style';
                    style.textContent = '#smk, .smk, .smk-janela { display: none !important; visibility: hidden !important; pointer-events: none !important; }';
                    parent.appendChild(style);
                }
            } else if (style) {
                style.remove();
            }
        } catch {}
    };
    window.__pbSetHideMarketLottery = (hide) => {
        window.__pbHideMarketLottery = Boolean(hide);
        applyHideMarketLottery();
    };
    applyHideMarketLottery();
    if (typeof document !== 'undefined' && document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', applyHideMarketLottery, { once: true });
    }

    if (typeof NativeWS === 'function') {
        try {
            window.WebSocket = new Proxy(NativeWS, {
                construct(target, args, newTarget) {
                    const ws = Reflect.construct(target, args, newTarget);
                    if (isPokeWsUrl(args[0])) bindSocket(ws);
                    return ws;
                },
            });
        } catch {}
    }

    window.__pbHubSend = (rawJson) => {
        try {
            const ws = window.__pbGameWs;
            if (!ws || ws.readyState !== 1) return false;
            ws.send(String(rawJson));
            return true;
        } catch {
            return false;
        }
    };

    window.__pbHubReadHunt = async (metric) => {
        try {
            const guide = globalThis.__pokeidleHunt;
            const calc = guide?.calculo;
            if (!guide?.engine?.analisar || !guide.carregarJogo || !calc?.pronto?.()) return null;
            const pokemon = calc.pkAtivo();
            const game = await guide.carregarJogo();
            if (!pokemon?.id || calc.pkAtivo()?.id !== pokemon.id) return null;
            const opts = calc.opcoes();
            const result = guide.engine.analisar(pokemon, calc.contexto(game, pokemon), {
                ...opts,
                ordem: metric || 'xp',
                soLiberadas: true,
            });
            const eligible = (result?.linhas || []).filter((row) => row.liberada && !row.inviavel);
            const regional = opts.regiao && eligible.filter((row) => row.regiao === opts.regiao);
            const pool = regional?.length ? regional : eligible;
            const isSafe = (row) => !row.umHit && !(Number(row.mortesH || 0) >= 0.5);
            const best = pool.find(isSafe) || pool[0];
            if (!best?.slug) return null;
            const value = { xp: best.xpPokemonH, ouro: best.ouroH, shiny: best.shinyH }[metric || 'xp'];
            if (!Number.isFinite(value) || value <= 0) return null;
            const ranked = pool
                .filter((row) => row?.slug)
                .map((row) => ({
                    slug: String(row.slug),
                    name: String(row.nome || row.slug),
                    level: Number(row.nivel || 0),
                    region: String(row.regiao || ''),
                    value: Number({ xp: row.xpPokemonH, ouro: row.ouroH, shiny: row.shinyH }[metric || 'xp'] || 0),
                    xpH: Number(row.xpPokemonH || 0),
                    goldH: Number(row.ouroH || 0),
                    shinyH: Number(row.shinyH || 0),
                    unsafe: Boolean(row.umHit || Number(row.mortesH || 0) >= 0.5),
                }));
            return {
                slug: best.slug,
                name: best.nome,
                pokemonId: pokemon.id,
                pokemonLevel: pokemon.level,
                level: best.nivel,
                region: best.regiao,
                value,
                unsafe: Boolean(best.umHit || Number(best.mortesH || 0) >= 0.5),
                extensionOptions: {
                    signature: JSON.stringify(Object.entries(opts).sort(([a], [b]) => a.localeCompare(b))),
                    selectedRegion: typeof opts.regiao === 'string' ? opts.regiao : '',
                    appliedRegion: regional?.length ? opts.regiao : '',
                },
                ranked,
            };
        } catch {
            return null;
        }
    };

    let lastSessionSig = '';
    const checkSession = () => {
        try {
            if (!/pokeidle\\.io/i.test(location.hostname || '')) return;
            const raw = localStorage.getItem('sessao');
            if (!raw) return;
            const dispositivo = localStorage.getItem('id-dispositivo') || '';
            const sig = raw + '|' + dispositivo;
            if (sig === lastSessionSig) return;
            lastSessionSig = sig;
            const parsed = JSON.parse(raw);
            if (parsed && parsed.nick && parsed.token) {
                window.postMessage({
                    __pbHub: 'session',
                    session: {
                        nick: parsed.nick,
                        token: parsed.token,
                        provedor: parsed.provedor || null,
                        dispositivo: dispositivo || null,
                    },
                }, '*');
            }
        } catch {}
    };
    setInterval(checkSession, 2500);
    setTimeout(checkSession, 800);

    const nativeRAF = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null;
    const nativeCAF = typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : null;
    window.__pbThrottleHidden = false;
    let nextThrottledRafId = -1;
    const throttledRafTimers = new Map();
    if (nativeRAF) {
        window.requestAnimationFrame = (cb) => {
            if (!window.__pbThrottleHidden || typeof cb !== 'function') return nativeRAF(cb);
            const id = nextThrottledRafId--;
            const timer = setTimeout(() => {
                throttledRafTimers.delete(id);
                try {
                    cb(performance.now());
                } catch {}
            }, 180);
            throttledRafTimers.set(id, timer);
            return id;
        };
    }
    window.cancelAnimationFrame = (id) => {
        const timer = throttledRafTimers.get(id);
        if (timer !== undefined) {
            clearTimeout(timer);
            throttledRafTimers.delete(id);
            return;
        }
        if (nativeCAF) nativeCAF(id);
    };

    if (typeof window.addEventListener === 'function') {
        window.addEventListener('message', (ev) => {
            if (ev.source !== window || !ev.data || typeof ev.data !== 'object' || !ev.data.__pbHubCmd) return;
            const cmd = ev.data.__pbHubCmd;
            if (cmd === 'send') {
                window.__pbHubSend(ev.data.rawJson);
            } else if (cmd === 'read-hunt') {
                Promise.resolve(window.__pbHubReadHunt(ev.data.metric))
                    .then((result) => window.postMessage({
                        __pbHub: 'hunt-result',
                        queryId: ev.data.queryId,
                        result: result ?? null,
                    }, '*'))
                    .catch(() => window.postMessage({
                        __pbHub: 'hunt-result',
                        queryId: ev.data.queryId,
                        result: null,
                    }, '*'));
            } else if (cmd === 'throttle') {
                window.__pbThrottleHidden = Boolean(ev.data.hidden);
            }
        });
    }
})();`;

const injectMainWorldHook = () => {
    try {
        webFrame.executeJavaScript(MAIN_WORLD_HOOK, false);
    } catch {
        // Re-injetado no DOMContentLoaded caso falhe antes da carga inicial
    }
};
injectMainWorldHook();
window.addEventListener('DOMContentLoaded', injectMainWorldHook, { once: true });

let sentAlive = false;

window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
    if (ev.data.__pbHub === 'ws-frame' && typeof ev.data.data === 'string') {
        ipcRenderer.send('hub:webview-direct-ws-frame', ev.data.data);
        if (!sentAlive) {
            sentAlive = true;
            ipcRenderer.sendToHost('pb-ws-alive', true);
        }
    } else if (ev.data.__pbHub === 'session' && ev.data.session) {
        ipcRenderer.send('hub:webview-direct-session', ev.data.session);
    } else if (ev.data.__pbHub === 'hunt-result') {
        ipcRenderer.send('hub:webview-hunt-result', {
            queryId: ev.data.queryId,
            result: ev.data.result ?? null,
        });
    } else if (ev.data.__pbHub === 'game-cmd' && typeof ev.data.t === 'string') {
        ipcRenderer.send('hub:webview-game-cmd', { t: ev.data.t.slice(0, 60), keys: String(ev.data.keys || '').slice(0, 200) });
    } else if (ev.data.__pbHub === 'game-eco-preserved') {
        ipcRenderer.sendToHost('pb-game-eco', true);
    }
});

// Controle manual: um clique ou tecla SEU nesta janela avisa o Hub, que pausa os comandos do bot nesta
// conta enquanto você joga. Só eventos de verdade (isTrusted) contam; no máximo um aviso a cada 2 s.
let lastUserInputSentAt = 0;
const noteUserInput = (ev) => {
    if (!ev || ev.isTrusted !== true) return;
    const t = Date.now();
    if (t - lastUserInputSentAt < 2_000) return;
    lastUserInputSentAt = t;
    ipcRenderer.send('hub:webview-user-input');
};
window.addEventListener('pointerdown', noteUserInput, true);
window.addEventListener('keydown', noteUserInput, true);

// Preenchimento do login/cadastro a partir da tela inicial do Hub. Só roda na página oficial do jogo.
// O bot preenche os campos; marcar "Tenho 18 anos e aceito os Termos", resolver a verificação anti-robô
// e digitar o código do e-mail ficam sempre com você.
const OFFICIAL_ORIGIN = 'https://pokeidle.io';
const setFieldValue = (el, value) => {
    if (!el) return false;
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) desc.set.call(el, String(value ?? ''));
    else el.value = String(value ?? '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
};
// Espera o campo aparecer na tela (o formulário de login fica no DOM escondido mesmo com a conta logada).
const waitFor = (selector, timeoutMs = 15_000) => new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
        const el = document.querySelector(selector);
        if (el && el.offsetParent !== null) return resolve(el);
        if (Date.now() - started > timeoutMs) return resolve(null);
        setTimeout(tick, 250);
    };
    tick();
});
// Resultado do login/cadastro para a tela de contas do Hub: lê só o que a página mostra (formulário sumiu,
// mensagem de erro, pedido de código do e-mail). Nada é clicado aqui.
const visible = (el) => Boolean(el && el.offsetParent !== null);
function readPageError() {
    const sel = '.erro, .error, .msg-erro, .login-erro, [role="alert"], .alerta, .aviso-erro, .toast-erro';
    for (const el of document.querySelectorAll(sel)) {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && visible(el)) return t.slice(0, 200);
    }
    return '';
}
function watchAutofillOutcome(mode) {
    const started = Date.now();
    let lastErr = '';
    const tick = () => {
        if (location.origin !== OFFICIAL_ORIGIN) return;
        const formId = mode === 'signup' ? '#cad-nick' : '#login-id';
        if (visible(document.querySelector('#confirma-codigo'))) {
            ipcRenderer.sendToHost('pb-autofill-result', { mode, stage: 'code', message: 'Falta o código: veja seu e-mail e digite na janela do jogo.' });
            if (Date.now() - started < 15 * 60_000) setTimeout(tick, 2_000);
            return;
        }
        if (!visible(document.querySelector(formId)) && !visible(document.querySelector('#login-id')) && !visible(document.querySelector('#cad-nick'))) {
            ipcRenderer.sendToHost('pb-autofill-result', { mode, ok: true, message: mode === 'signup' ? 'Conta criada.' : 'Login feito.' });
            return;
        }
        const err = readPageError();
        if (err && err !== lastErr) {
            lastErr = err;
            ipcRenderer.sendToHost('pb-autofill-result', { mode, ok: false, message: err });
        }
        if (Date.now() - started < 10 * 60_000) setTimeout(tick, 1_500);
        else ipcRenderer.sendToHost('pb-autofill-result', { mode, ok: false, timeout: true, message: 'Não terminou em 10 minutos. Confira a janela do jogo.' });
    };
    setTimeout(tick, 1_500);
}

ipcRenderer.on('pb-autofill', async (_ev, payload) => {
    try {
        if (location.origin !== OFFICIAL_ORIGIN || !payload || typeof payload !== 'object') return;
        if (payload.mode === 'signup') {
            const tab = [...document.querySelectorAll('.login-aba')].find((b) => /criar/i.test(b.textContent || ''));
            tab?.click();
            const nick = await waitFor('#cad-nick');
            if (!nick) return;
            setFieldValue(nick, payload.nick);
            setFieldValue(document.querySelector('#cad-email'), payload.email);
            setFieldValue(document.querySelector('#cad-senha'), payload.password);
            setFieldValue(document.querySelector('#cad-senha2'), payload.password);
            const terms = document.querySelector('#cad-termos');
            terms?.scrollIntoView({ block: 'center' });
            terms?.focus();
            ipcRenderer.sendToHost('pb-autofill-done', { mode: 'signup' });
            watchAutofillOutcome('signup');
            return;
        }
        const id = await waitFor('#login-id');
        if (!id) return;
        setFieldValue(id, payload.login);
        setFieldValue(document.querySelector('#login-senha'), payload.password);
        document.querySelector('#entrar')?.focus();
        ipcRenderer.sendToHost('pb-autofill-done', { mode: 'login' });
        watchAutofillOutcome('login');
        // Entra sozinho só depois que a verificação anti-robô do próprio site liberar (o token aparece no
        // formulário). Se ela pedir interação, quem resolve é você; o bot nunca tenta resolver.
        if (payload.submit !== true) return;
        const started = Date.now();
        const trySubmit = () => {
            if (location.origin !== OFFICIAL_ORIGIN || !document.querySelector('#login-id')?.offsetParent) return;
            const field = document.querySelector('#form-entrar [name="cf-turnstile-response"]') || document.querySelector('[name="cf-turnstile-response"]');
            const token = field?.value || '';
            if (token) {
                document.querySelector('#entrar')?.click();
                return;
            }
            if (Date.now() - started < 120_000) setTimeout(trySubmit, 1_000);
            else ipcRenderer.sendToHost('pb-autofill-result', { mode: 'login', ok: false, message: 'A verificação anti-robô não liberou. Resolva na janela do jogo e clique em Entrar.' });
        };
        setTimeout(trySubmit, 800);
    } catch {
        // página mudou no meio: o usuário entra na mão
    }
});

ipcRenderer.on('pb-direct-ws-send', (_ev, rawJson) => {
    window.postMessage({ __pbHubCmd: 'send', rawJson }, '*');
});
ipcRenderer.on('pb-direct-read-hunt', (_ev, payload) => {
    window.postMessage({ __pbHubCmd: 'read-hunt', ...(payload || {}) }, '*');
});
ipcRenderer.on('pb-direct-throttle', (_ev, payload) => {
    window.postMessage({ __pbHubCmd: 'throttle', hidden: Boolean(payload?.hidden) }, '*');
});
