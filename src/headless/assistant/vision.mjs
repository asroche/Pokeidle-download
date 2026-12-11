// "O que o bot vê": um retrato legível de tudo que o jogo manda para a conta (treinador, equipe, Pokémon
// capturados, mochila, Pokédex) e um leitor leve do chat (avisos do servidor, mensagens fixadas e as últimas
// mensagens). Só lê: nada aqui manda comando ao jogo.

import { ITEM_IDS, POTION_NAMES } from '../protocol-engine.mjs';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const BALL_NAMES = Object.freeze({ 1: 'Poké Ball', 2: 'Great Ball', 3: 'Super Ball', 4: 'Ultra Ball', 5: 'Beast Ball' });
const EGG_IDS = new Set([70091, 70092, 70093, 70094]);
const MAX_TEXT = 280;

/** Palavras que indicam evento com bônus no aviso do servidor ou em mensagem fixada. */
const EVENT_RE = /\b(evento|event|b[oô]nus|bonus|dobro|double|2x|3x|xp|drop|shiny|boost|promo[cç][aã]o|desconto|sazonal)\b/i;

function textOf(m) {
    const raw = m?.msg ?? m?.texto ?? m?.mensagem ?? m?.txt ?? m?.text ?? m?.conteudo ?? '';
    const s = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? String(raw.texto ?? raw.msg ?? '') : String(raw));
    return s.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function authorOf(m) {
    const a = m?.nick ?? m?.autor ?? m?.de ?? m?.user ?? m?.usuario ?? '';
    return String(a || '').slice(0, 40);
}

function entryOf(m, kind, nowMs) {
    const text = textOf(m);
    if (!text) return null;
    return { kind, author: authorOf(m), text, at: num(m?.ts ?? m?.em ?? m?.data, nowMs) || nowMs, event: EVENT_RE.test(text) };
}

/**
 * Leitor do chat do jogo. Guarda pouco (últimas mensagens, avisos e fixadas) para não pesar.
 * Os nomes dos campos do chat não são documentados, por isso o leitor aceita as variações mais comuns.
 */
export function createChatFeed({ maxMessages = 30, maxNotices = 10, now = Date.now } = {}) {
    let messages = [];
    let notices = [];
    let pinned = [];

    const push = (list, entry, max) => {
        const next = [...list, entry];
        return next.length > max ? next.slice(next.length - max) : next;
    };

    /** Recebe um frame do jogo. Devolve true quando era do chat. */
    const ingest = (m) => {
        const t = String(m?.t || '');
        if (!t.startsWith('chat')) return false;
        const ts = now();
        if (t === 'chat') {
            const e = entryOf(m, 'msg', ts);
            if (e) messages = push(messages, e, maxMessages);
        } else if (t === 'chat.historico') {
            const list = Array.isArray(m.lista) ? m.lista : Array.isArray(m.msgs) ? m.msgs : Array.isArray(m.historico) ? m.historico : [];
            messages = list.map((x) => entryOf(x, 'msg', ts)).filter(Boolean).slice(-maxMessages);
        } else if (t === 'chat.aviso') {
            const e = entryOf(m, 'aviso', ts);
            if (e) notices = push(notices, e, maxNotices);
        } else if (t === 'chat.fixadas') {
            const list = Array.isArray(m.lista) ? m.lista : Array.isArray(m.fixadas) ? m.fixadas : [];
            pinned = list.map((x) => entryOf(x, 'fixada', ts)).filter(Boolean).slice(-maxNotices);
        } else if (t === 'chat.fixada') {
            const e = entryOf(m, 'fixada', ts);
            if (e) pinned = push(pinned.filter((p) => p.text !== e.text), e, maxNotices);
        }
        return true;
    };

    const snapshot = () => ({
        messages: messages.slice(-10),
        notices: [...notices],
        pinned: [...pinned],
        events: [...notices, ...pinned].filter((e) => e.event).slice(-5),
        total: messages.length,
    });

    return { ingest, snapshot };
}

function itemName(id, catalog) {
    const n = Number(id);
    if (BALL_NAMES[n]) return BALL_NAMES[n];
    return catalog?.itemNames?.[n] || catalog?.itemNames?.[String(n)] || POTION_NAMES[n] || (n === ITEM_IDS.REVIVE ? 'Revive' : n === ITEM_IDS.MAX_REVIVE ? 'Max Revive' : `Item #${n}`);
}

function bagGroup(id) {
    const n = Number(id);
    if (POTION_NAMES[n]) return 'potions';
    if (n === ITEM_IDS.REVIVE || n === ITEM_IDS.MAX_REVIVE) return 'revives';
    if (EGG_IDS.has(n)) return 'eggs';
    return 'others';
}

/**
 * Monta o retrato legível da conta.
 * @param {object} p
 * @param {object|null} p.state Estado mesclado do jogo.
 * @param {object} p.input Entrada do Assistente (buildAdvisorInput).
 * @param {object} [p.catalog] Nomes de itens e espécies.
 * @param {object|null} [p.chat] Retrato do leitor de chat.
 */
export function buildAccountVision({ state = null, input = {}, catalog = {}, chat = null } = {}) {
    if (!state) return { ready: false, chat: chat || null };
    const pokes = Array.isArray(state.pokemons) ? state.pokemons.filter((p) => p && p.id != null) : [];
    const balls = Object.entries(state.balls || {})
        .map(([id, qty]) => ({ id: Number(id), name: itemName(id, catalog), qty: num(qty) }))
        .filter((b) => b.qty > 0)
        .sort((a, b) => a.id - b.id);
    const bag = { potions: [], revives: [], eggs: [], others: [] };
    for (const [id, qty] of Object.entries(state.items || {})) {
        const q = num(qty);
        if (!(q > 0)) continue;
        bag[bagGroup(id)].push({ id: Number(id), name: itemName(id, catalog), qty: q });
    }
    for (const k of Object.keys(bag)) bag[k].sort((a, b) => b.qty - a.qty);
    const dex = state.pokedex && typeof state.pokedex === 'object' ? Object.keys(state.pokedex).length : null;
    return {
        ready: true,
        trainer: {
            nick: state.nick || state.profile?.nick || '',
            level: num(state.level),
            gold: num(state.gold),
            hunt: input.hunt?.name || state.huntSlug || null,
            atCenter: Boolean(state.noCentro),
        },
        team: (input.team || []).map((p) => ({ name: p.name, level: p.level, hpPct: p.hpPct == null ? null : Math.round(p.hpPct), active: p.isActive, shiny: p.shiny })),
        captured: {
            total: pokes.length,
            shiny: pokes.filter((p) => p.shiny).length,
            best: (input.bench || []).slice(0, 5).map((p) => ({ name: p.name, level: p.level, shiny: p.shiny })),
        },
        bag: { balls, ...bag, othersCount: bag.others.length, others: bag.others.slice(0, 12) },
        pokedex: dex,
        chat: chat || null,
    };
}

/**
 * Cena ao vivo para a miniatura do Hub quando a conta roda sem o jogo aberto: o Pokémon ativo, os selvagens
 * do campo (ou, sem o feed de campo, as espécies da hunt) e o contador de abates para animar.
 */
export function buildLiveScene({ state = null, input = {}, catalog = {}, mobs = [], kills = 0, dexOf = () => 0 } = {}) {
    if (!state) return null;
    const pk = (state.pokemons || []).find((p) => p && String(p.id) === String(state.activeId)) || null;
    const active = pk ? {
        name: input.active?.name || pk.nome || pk.name || '',
        level: num(pk.level ?? pk.nivel, 1),
        hpPct: input.active?.hpPct == null ? null : Math.round(input.active.hpPct),
        shiny: Boolean(pk.shiny),
        dex: dexOf(pk.speciesId, pk.nome || pk.name || ''),
    } : null;
    let wild = (Array.isArray(mobs) ? mobs : [])
        .filter((m) => m && !m.morto)
        .slice(0, 3)
        .map((m) => ({
            name: String(m.nome || ''),
            level: num(m.level, 0),
            hpPct: num(m.maxHp) > 0 ? Math.max(0, Math.min(100, Math.round((num(m.hp) / num(m.maxHp)) * 100))) : null,
            shiny: Boolean(m.shiny),
            dex: dexOf(m.speciesId, m.nome || ''),
        }));
    let fromField = wild.length > 0;
    if (!fromField && state.huntSlug) {
        const especies = catalog?.huntsBySlug?.[state.huntSlug]?.especies || [];
        wild = [...especies].sort((a, b) => num(b.pontos) - num(a.pontos)).slice(0, 3)
            .map((e) => ({ name: String(e.nome || ''), level: 0, hpPct: null, shiny: false, dex: dexOf(e.pokeId, e.nome || '') }));
        fromField = false;
    }
    return {
        hunt: input.hunt?.name || state.huntSlug || null,
        atCenter: Boolean(state.noCentro),
        active,
        wild,
        fromField,
        kills: num(kills),
    };
}
