// Alertas no Discord e/ou Telegram: shiny, morte do Pokémon, erros e um relatório diário por conta.
//
// Configuração em `.pokebot-alertas.json` na pasta de dados (ou variáveis de ambiente):
// {
//   "discordWebhook": "https://discord.com/api/webhooks/...",   // ou NEXO_DISCORD_WEBHOOK
//   "telegramToken": "123:ABC",                                  // ou NEXO_TELEGRAM_TOKEN
//   "telegramChatId": "123456",                                  // ou NEXO_TELEGRAM_CHAT
//   "eventos": { "shiny": true, "morte": true, "erro": true },
//   "relatorioDiarioHora": 9                                     // 0-23, ou null para desligar
// }
// Sem webhook nem token configurado, nada é enviado.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ALERT_CONFIG_FILE = '.pokebot-alertas.json';
const DEFAULT_EVENTS = Object.freeze({ shiny: true, morte: true, erro: true });
const MAX_PER_MINUTE = 20;

/** Lê a configuração de alertas. Devolve sempre um objeto completo. */
export function loadAlertConfig(dataRoot, { env = process.env } = {}) {
    let raw = {};
    const file = dataRoot ? join(dataRoot, ALERT_CONFIG_FILE) : '';
    if (file && existsSync(file)) {
        try { raw = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { raw = {}; }
    }
    const str = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
    const hour = Number(raw.relatorioDiarioHora ?? 9);
    return {
        discordWebhook: str(env.NEXO_DISCORD_WEBHOOK || raw.discordWebhook),
        telegramToken: str(env.NEXO_TELEGRAM_TOKEN || raw.telegramToken),
        telegramChatId: str(env.NEXO_TELEGRAM_CHAT || raw.telegramChatId),
        eventos: { ...DEFAULT_EVENTS, ...(raw.eventos && typeof raw.eventos === 'object' ? raw.eventos : {}) },
        relatorioDiarioHora: raw.relatorioDiarioHora === null || !Number.isInteger(hour) || hour < 0 || hour > 23 ? null : hour,
    };
}

const isDiscordWebhook = (url) => /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url);

/**
 * Cria o enviador. `notify(evento, texto, { key, cooldownMs })` respeita o tipo de evento ligado,
 * não repete a mesma `key` dentro do `cooldownMs` e manda no máximo 20 mensagens por minuto.
 */
export function createNotifier(config, { fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {} } = {}) {
    const discord = isDiscordWebhook(config?.discordWebhook || '') ? config.discordWebhook : '';
    const tgToken = /^\d+:[\w-]+$/.test(config?.telegramToken || '') ? config.telegramToken : '';
    const tgChat = config?.telegramChatId || '';
    const enabled = Boolean(discord || (tgToken && tgChat));
    const lastByKey = new Map();
    let windowStart = 0;
    let windowCount = 0;

    const post = async (text) => {
        const body = String(text).slice(0, 1900);
        const jobs = [];
        if (discord) {
            jobs.push(fetchImpl(discord, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ content: body, allowed_mentions: { parse: [] } }),
            }));
        }
        if (tgToken && tgChat) {
            jobs.push(fetchImpl(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ chat_id: tgChat, text: body, disable_web_page_preview: true }),
            }));
        }
        const results = await Promise.allSettled(jobs);
        for (const r of results) {
            if (r.status === 'rejected') log(`Alerta nao enviado: ${r.reason?.message || r.reason}`);
            else if (r.value && r.value.ok === false) log(`Alerta recusado (HTTP ${r.value.status}).`);
        }
    };

    const notify = (evento, text, { key = '', cooldownMs = 0 } = {}) => {
        if (!enabled || !text) return false;
        if (evento && config.eventos?.[evento] === false) return false;
        const t = now();
        if (key && cooldownMs > 0) {
            const last = lastByKey.get(key);
            if (last !== undefined && t - last < cooldownMs) return false;
            lastByKey.set(key, t);
        }
        if (t - windowStart >= 60_000) {
            windowStart = t;
            windowCount = 0;
        }
        if (windowCount >= MAX_PER_MINUTE) return false;
        windowCount += 1;
        void post(text).catch(() => {});
        return true;
    };

    return { enabled, notify };
}

const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('pt-BR');

/** Texto do relatório: uma linha por conta com tempo, gold líquido, capturas, shinies e mortes. */
export function formatDailyReport(entries = []) {
    const lines = ['📊 Relatório PokeIdle (desde o início da sessão de farm)'];
    if (!entries.length) lines.push('Nenhuma conta ativa.');
    for (const e of entries) {
        const s = e.stats || {};
        const h = (Number(s.uptimeSec) || 0) / 3600;
        lines.push(
            `• Conta ${e.account}${e.nick ? ` (${e.nick})` : ''}: ${h.toFixed(1)} h · ` +
            `gold líquido ${fmt(s.netGold)} (${fmt(s.netGoldPerHour)}/h) · ` +
            `capturas ${fmt(s.captures)} · shinies ${fmt(s.shiniesCaptured)}` +
            `${s.shiniesMissed ? ` (${fmt(s.shiniesMissed)} perdidos)` : ''} · mortes ${fmt(s.playerDeaths)}`
        );
    }
    return lines.join('\n');
}

/** Diz se o relatório diário deve sair agora (na hora marcada, uma vez por dia). */
export function shouldSendDailyReport(hour, lastSentDay, date = new Date()) {
    if (hour === null || hour === undefined) return false;
    const day = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    return date.getHours() === hour && lastSentDay !== day ? day : false;
}
