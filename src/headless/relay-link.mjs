// Ligação do bot do PC com o servidor do GengarBot (sem Tailscale).
//
// O PC conecta DE SAÍDA ao servidor (WebSocket sobre TLS) com o token deste aparelho. Quando o app do
// celular da mesma conta pede uma tela ou manda um comando, o pedido chega aqui e é repassado ao painel
// local (mobile-sync, em 127.0.0.1) com o token local; a resposta volta pelo mesmo caminho.
//
// Segurança:
// - Só passam os endereços que o app usa (lista abaixo). Instalação, sincronização, pareamento por PIN e
//   o token local ficam de fora.
// - Login, senha e sessão do PokeIdle nunca saem do PC: o servidor só vê comandos do painel e o resumo.
// - O token deste aparelho fica criptografado no disco (secret-store: DPAPI no Windows).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { decryptText, encryptText, isEncrypted } from './secret-store.mjs';

export const DEFAULT_RELAY_SERVER = 'https://gengarbot-servidor.fly.dev';
export const RELAY_CONFIG_FILENAME = '.pokebot-servidor.json';
const CHUNK_CHARS = 120_000; // abaixo do limite de 256 KB por mensagem do servidor
const LOCAL_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
const SECRET_CONTEXT = 'servidor-gengarbot';
// O servidor derruba quem passa de 150 mensagens/s (rajada de 400) ou 4 MB/s (rajada de 12 MB):
// aqui fica abaixo disso, com folga.
const SEND_RATE = { perSecond: 120, burst: 320 };
const SEND_BYTES = { perSecond: 3 * 1024 * 1024, burst: 9 * 1024 * 1024 };
// Respostas de texto acima disso vão comprimidas (gzip) quando o app aceita (z: 1 no pedido).
const GZIP_MIN_BYTES = 1024;

/** Endereços do painel local que o app pode usar pelo servidor. Todo o resto é recusado. */
export function isRelayPathAllowed(method, rawPath) {
    let url;
    try {
        url = new URL(String(rawPath || ''), 'http://x');
    } catch {
        return false;
    }
    if (!String(rawPath).startsWith('/')) return false;
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (p.includes('..')) return false;
    const m = String(method || 'GET').toUpperCase();
    if (m === 'GET' && (p === '/app' || p === '/app/icone' || p === '/icon.png')) return true;
    if (m === 'GET' && ['/api/info', '/api/painel', '/api/hunts', '/api/hunts/choices', '/api/snapshots'].includes(p)) return true;
    if (m === 'POST' && p === '/api/action') return true;
    if ((m === 'GET' || m === 'POST') && p.startsWith('/api/app/')) return true;
    return false;
}

export function loadRelayConfig(dataRoot) {
    const file = join(dataRoot, RELAY_CONFIG_FILENAME);
    if (!existsSync(file)) return null;
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        // Sem DPAPI (fora do Windows) o token fica em texto puro, como as outras sessões do bot.
        const token = isEncrypted(raw.token) ? decryptText(raw.token, SECRET_CONTEXT) : raw.token;
        if (!raw.server || !token) return null;
        return { server: String(raw.server), token, deviceId: raw.deviceId || '', name: raw.name || '', email: raw.email || '' };
    } catch {
        return null;
    }
}

export function saveRelayConfig(dataRoot, { server, token, deviceId, name, email = '' }) {
    const file = join(dataRoot, RELAY_CONFIG_FILENAME);
    const data = { server, token: encryptText(token, SECRET_CONTEXT) || token, deviceId, name, email, savedAt: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export function clearRelayConfig(dataRoot) {
    const file = join(dataRoot, RELAY_CONFIG_FILENAME);
    if (existsSync(file)) unlinkSync(file);
}

/** Troca o código de 8 letras (gerado em /conta ou no app) por um token deste PC. */
export async function pairPcWithCode({ dataRoot, code, name, server = DEFAULT_RELAY_SERVER, fetchImpl = fetch }) {
    const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== 8) throw new Error('O código tem 8 letras e números (ex.: ABCD-2345).');
    const res = await fetchImpl(`${server.replace(/\/+$/, '')}/api/dispositivo/parear`, {
        signal: AbortSignal.timeout(20_000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codigo: clean, nome: String(name || hostname() || 'PC').slice(0, 40) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = {
            codigo_invalido: 'Código errado ou vencido. Gere outro (vale 10 minutos).',
            muitas_tentativas: 'Muitas tentativas. Espere um minuto.',
            limite_de_dispositivos: 'Sua conta já tem aparelhos demais. Remova um em /conta.',
        }[data.erro];
        throw new Error(msg || `O servidor recusou (${data.erro || res.status}).`);
    }
    if (data.dispositivo?.kind !== 'pc') throw new Error('Esse código é para celular. Gere um "Código para o PC".');
    const cfg = { server: server.replace(/\/+$/, ''), token: data.token, deviceId: data.dispositivo.id, name: data.dispositivo.name };
    saveRelayConfig(dataRoot, cfg);
    return cfg;
}

/**
 * Entra (ou cria a conta) com e-mail e senha da conta GengarBot e guarda o token deste PC.
 * A senha vai só para o servidor do GengarBot (HTTPS) e não fica salva aqui. A conta do PokeIdle nunca sai do PC.
 */
export async function loginPcWithAccount({ dataRoot, email, senha, criar = false, nova = '', name, server = DEFAULT_RELAY_SERVER, fetchImpl = fetch }) {
    const cleanEmail = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Error('Digite um e-mail válido.');
    if (!senha) throw new Error('Digite a senha.');
    const base = server.replace(/\/+$/, '');
    let res;
    try {
        const rota = nova ? 'trocar-senha' : criar ? 'criar' : 'entrar';
        res = await fetchImpl(`${base}/api/dispositivo/${rota}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: cleanEmail, senha: String(senha), ...(nova ? { nova: String(nova) } : {}), tipo: 'pc', nome: String(name || hostname() || 'PC').slice(0, 40) }),
            signal: AbortSignal.timeout(20_000),
        });
    } catch (err) {
        const why = err?.name === 'TimeoutError' ? 'o servidor demorou demais para responder' : (err?.cause?.code || err?.message || 'sem resposta');
        throw new Error(`Não consegui falar com o servidor do GengarBot (${why}). Confira a internet e tente de novo.`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = {
            credenciais_invalidas: 'E-mail ou senha errados. Se não lembrar a senha, use "Esqueci a senha".',
            email_em_uso: 'Esse e-mail já tem conta (com a senha que você escolheu antes). Use Entrar, ou "Esqueci a senha" se não lembrar.',
            email_invalido: 'Digite um e-mail válido.',
            senha_curta: 'A senha precisa ter pelo menos 10 caracteres.',
            senha_fraca: 'Senha fraca demais. Use uma frase ou misture letras e números.',
            cadastro_fechado: 'Cadastro de contas novas fechado no momento.',
            conta_bloqueada: 'Conta bloqueada. Fale com o suporte.',
            senha_igual_provisoria: 'Escolha uma senha diferente da provisória.',
            sem_senha_provisoria: 'Esta conta não está com senha provisória. Use Entrar.',
            conta_travada_temporariamente: 'Senha errada 5 vezes: a conta fica travada por 15 minutos. Espere e tente com a senha certa.',
            muitas_tentativas: 'Muitas tentativas. Espere um minuto.',
            limite_de_dispositivos: 'Sua conta já tem aparelhos demais. Remova um em /conta.',
        }[data.erro];
        if (data.erro === 'trocar_senha') {
            throw Object.assign(new Error('Você entrou com uma senha provisória. Escolha a sua senha nova.'), { code: 'trocar_senha' });
        }
        // Servidor antigo, sem "criar" para aparelhos, responde como rota que pede login.
        if (criar && (data.erro === 'nao_autorizado' || data.erro === 'nao_encontrado')) {
            throw new Error('O servidor ainda não aceita criar conta por aqui. Crie em gengarbot-servidor.fly.dev/conta e depois use Entrar.');
        }
        throw new Error(msg || `O servidor recusou (${data.erro || res.status}).`);
    }
    if (data.dispositivo?.kind && data.dispositivo.kind !== 'pc') throw new Error('O servidor registrou este aparelho como celular. Tente de novo.');
    const cfg = { server: base, token: data.token, deviceId: data.dispositivo?.id || '', name: data.dispositivo?.name || '', email: cleanEmail };
    saveRelayConfig(dataRoot, cfg);
    return cfg;
}

/** "Esqueci a senha": o servidor manda um link por e-mail para escolher a senha nova. */
export async function requestPasswordReset({ email, server = DEFAULT_RELAY_SERVER, fetchImpl = fetch }) {
    const cleanEmail = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Error('Digite o seu e-mail no campo acima.');
    let res;
    try {
        res = await fetchImpl(`${server.replace(/\/+$/, '')}/api/dispositivo/esqueci`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: cleanEmail }),
            signal: AbortSignal.timeout(20_000),
        });
    } catch {
        throw new Error('Não consegui falar com o servidor do GengarBot. Confira a internet e tente de novo.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = {
            email_indisponivel: 'O envio de e-mail ainda não está ligado. Fale com o suporte.',
            muitas_tentativas: 'Muitos pedidos. Espere alguns minutos.',
        }[data.erro];
        throw new Error(msg || `O servidor recusou (${data.erro || res.status}).`);
    }
    return { ok: true, email: cleanEmail };
}

/**
 * Mantém a ligação com o servidor e atende os pedidos do app.
 * localUrl/localToken: painel local (mobile-sync). getGameAccounts: quantas contas do jogo estão neste PC.
 */
export function createRelayLink({
    config,
    localUrl,
    localToken,
    getGameAccounts = () => 0,
    version = '',
    log = () => {},
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = fetch,
}) {
    let ws = null;
    let stopped = false;
    let retryMs = RECONNECT_MIN_MS;
    let retryTimer = null;
    let lastGameAccounts = -1;
    let gameTimer = null;
    const state = { status: 'conectando', error: '', celulares: 0, since: 0 };

    const wsUrl = `${config.server.replace(/^http/i, 'ws')}/ws`;

    // Duas filas: respostas do painel (pequenas, a pessoa espera por elas) passam na frente de ícones e da página.
    const queues = { alta: [], baixa: [] };
    let tokens = SEND_RATE.burst;
    let byteTokens = SEND_BYTES.burst;
    let lastRefill = Date.now();
    let flushTimer = null;
    const pending = () => queues.alta.length + queues.baixa.length;
    const flush = () => {
        flushTimer = null;
        const now = Date.now();
        const dt = (now - lastRefill) / 1000;
        tokens = Math.min(SEND_RATE.burst, tokens + dt * SEND_RATE.perSecond);
        byteTokens = Math.min(SEND_BYTES.burst, byteTokens + dt * SEND_BYTES.perSecond);
        lastRefill = now;
        while (pending()) {
            if (!ws || ws.readyState !== 1) { queues.alta.length = 0; queues.baixa.length = 0; return; }
            const q = queues.alta.length ? queues.alta : queues.baixa;
            const next = q[0];
            if (tokens < 1 || byteTokens < next.length) break;
            q.shift();
            ws.send(next);
            tokens -= 1;
            byteTokens -= next.length;
        }
        if (pending()) flushTimer = setTimeout(flush, 10);
    };
    const send = (msg, prioridade = 'alta') => {
        if (!ws || ws.readyState !== 1) return;
        queues[prioridade].push(JSON.stringify(msg));
        if (!flushTimer) flush();
    };

    function reply(to, data, prioridade) {
        send({ t: 'to', to, data }, prioridade);
    }

    async function handleRequest(from, req) {
        const rid = String(req.rid || '').slice(0, 64);
        const method = String(req.m || 'GET').toUpperCase();
        const path = String(req.p || '');
        // Ícones e a página inteira vão na fila de baixo; o resto (painel, mercado, comandos) na de cima.
        const prioridade = /^\/(app\/icone|icon\.png|app(\?|$))/.test(path) ? 'baixa' : 'alta';
        const done = (st, ct, buf) => {
            let body = Buffer.from(buf);
            const extra = {};
            // Mesma resposta que o app já tem (ETag): manda só "não mudou".
            if (st === 200 && req.e !== undefined) {
                const etag = createHash('sha1').update(body).digest('base64url').slice(0, 20);
                extra.e = etag;
                if (req.e === etag) { st = 304; body = Buffer.alloc(0); }
            }
            if (req.z && body.length >= GZIP_MIN_BYTES && /json|text|javascript|svg|xml/i.test(ct || '')) {
                const gz = gzipSync(body, { level: 6 });
                if (gz.length < body.length) { body = gz; extra.z = 'gzip'; }
            }
            const b64 = body.toString('base64');
            const n = Math.max(1, Math.ceil(b64.length / CHUNK_CHARS));
            for (let i = 0; i < n; i++) {
                reply(from, { k: 'res', rid, st, ct, i, n, d: b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS), ...(i === 0 ? extra : {}) }, prioridade);
            }
        };
        if (!rid) return;
        // Stream contínuo não passa pelo servidor: o app cai para atualizar de tempos em tempos.
        if (path.startsWith('/api/painel/stream')) {
            done(501, 'application/json', JSON.stringify({ ok: false, error: 'sem stream' }));
            return;
        }
        if (!isRelayPathAllowed(method, path)) {
            done(403, 'application/json', JSON.stringify({ ok: false, error: 'Não disponível pelo servidor.' }));
            return;
        }
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), LOCAL_TIMEOUT_MS);
        try {
            const res = await fetchImpl(localUrl + path, {
                method,
                headers: {
                    Authorization: `Bearer ${localToken}`,
                    ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
                },
                body: method === 'POST' ? String(req.b || '') : undefined,
                signal: ctl.signal,
            });
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > MAX_RESPONSE_BYTES) {
                done(413, 'application/json', JSON.stringify({ ok: false, error: 'Resposta grande demais.' }));
                return;
            }
            done(res.status, res.headers.get('content-type') || 'application/octet-stream', buf);
        } catch (err) {
            done(502, 'application/json', JSON.stringify({ ok: false, error: 'O PC não respondeu.' }));
        } finally {
            clearTimeout(timer);
        }
    }

    function sendHello(force = false) {
        const n = Math.max(0, Math.min(4, Number(getGameAccounts()) || 0));
        if (!force && n === lastGameAccounts) return;
        lastGameAccounts = n;
        send({ t: 'hello', gameAccounts: n, version });
    }

    function connect() {
        if (stopped) return;
        state.status = 'conectando';
        let socket;
        try {
            socket = new WebSocketImpl(wsUrl);
        } catch (err) {
            state.status = 'erro';
            state.error = err?.message || String(err);
            scheduleReconnect();
            return;
        }
        ws = socket;
        socket.addEventListener('open', () => {
            socket.send(JSON.stringify({ t: 'auth', token: config.token }));
        });
        socket.addEventListener('message', (ev) => {
            let msg;
            try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
            if (msg.t === 'ok') {
                state.status = 'conectado';
                state.error = '';
                state.since = Date.now();
                retryMs = RECONNECT_MIN_MS;
                sendHello(true);
                log(`Conectado ao servidor como "${msg.device?.name || 'PC'}".`);
                return;
            }
            if (msg.t === 'presenca') {
                state.celulares = Number(msg.celulares) || 0;
                return;
            }
            if (msg.t === 'msg' && msg.fromKind === 'app' && msg.data && msg.data.k === 'req') {
                void handleRequest(msg.from, msg.data);
            }
        });
        socket.addEventListener('close', (ev) => {
            if (ws === socket) ws = null;
            const code = ev?.code;
            if (code === 4003 || code === 4005) {
                state.status = 'desligado';
                state.error = 'Este PC foi removido da conta (ou a conta foi bloqueada). Conecte de novo com um código.';
                log(state.error);
                return; // não adianta tentar de novo com o mesmo token
            }
            if (code === 4402) {
                state.status = 'sem_assinatura';
                state.error = 'Assinatura inativa.';
                retryMs = RECONNECT_MAX_MS;
            } else if (code === 4004) {
                state.status = 'outro_lugar';
                state.error = 'Este mesmo PC conectou de outro processo.';
                retryMs = RECONNECT_MAX_MS;
            } else if (!stopped) {
                state.status = 'reconectando';
            }
            scheduleReconnect();
        });
        socket.addEventListener('error', () => { /* o close vem em seguida */ });
    }

    function scheduleReconnect() {
        if (stopped || retryTimer) return;
        const wait = retryMs + Math.floor(Math.random() * 1000);
        retryMs = Math.min(RECONNECT_MAX_MS, retryMs * 2);
        retryTimer = setTimeout(() => {
            retryTimer = null;
            connect();
        }, wait);
        retryTimer.unref?.();
    }

    connect();
    gameTimer = setInterval(() => sendHello(false), 30_000);
    gameTimer.unref?.();

    return {
        status: () => ({ ...state, server: config.server, name: config.name, deviceId: config.deviceId, email: config.email || '' }),
        stop() {
            stopped = true;
            clearTimeout(retryTimer);
            clearInterval(gameTimer);
            try { ws?.close(1000, 'desligado'); } catch { /* já fechado */ }
            ws = null;
            state.status = 'desligado';
        },
    };
}
