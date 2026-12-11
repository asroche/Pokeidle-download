// Dados do app do celular (APK e página /app): ficha da conta, caixa de Pokémon, venda no mercado,
// troca de equipe e os alertas (shiny, conta caída) que viram notificação no Android.
//
// Tudo aqui é puro (sem rede, sem jogo): o controlador da conta (gui-server) junta o estado e chama
// estas funções; o servidor do celular (mobile-sync) só repassa.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export const TEAM_MAX = 6;
// O time do PokeIdle tem 5 vagas (docs/CONHECIMENTO-POKEIDLE.md). Só passa de 5 se o jogo já mostrar uma 6ª vaga ocupada.
export const TEAM_SIZE_DEFAULT = 5;
export function teamCapacity(pokemons) {
    let top = -1;
    for (const p of Array.isArray(pokemons) ? pokemons : []) if (p && p.slot != null && Number(p.slot) > top) top = Number(p.slot);
    return Math.min(TEAM_MAX, Math.max(TEAM_SIZE_DEFAULT, top + 1));
}
export const BOX_MAX = 3000;
const SHINY_HISTORY_TAIL_BYTES = 2 * 1024 * 1024;
const HUNT_HISTORY_MAX = 30;
const EVENTS_MAX = 300;

const BALL_NAMES = Object.freeze({ 1: 'Poke Ball', 2: 'Great Ball', 3: 'Super Ball', 4: 'Ultra Ball', 5: 'Beast Ball' });
const HEAL_IDS = new Set([200, 201, 202, 203, 204, 205, 206, 70070]);
const STONE_RE = /\b(?:stone|pedra)\b/i;
const RARE_RE = /\b(?:fragment|fragmento|ticket|token|mega|egg|ovo|bone|osso|piece|disk|disco|key|chave)\b/i;

const num = (v, d = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
};

/** Nome visível de um Pokémon do jogador. */
export function pokemonName(p, speciesName = null) {
    return String(p?.apelido || p?.nome || p?.name || speciesName || (p?.speciesId != null ? `#${p.speciesId}` : `#${p?.id ?? '?'}`));
}

/** Categoria de um item da mochila para a tela Itens. */
export function itemGroup(id, name) {
    const n = String(name || '');
    if (HEAL_IDS.has(Number(id))) return 'cura';
    if (STONE_RE.test(n) && !/fragment|fragmento|mega|shiny\s+egg/i.test(n)) return 'pedra';
    if (RARE_RE.test(n) || (Number(id) >= 70000 && Number(id) < 80000)) return 'raro';
    return 'outro';
}

const GROUP_LABELS = Object.freeze({ cura: 'Cura', pedra: 'Pedras de evolução', raro: 'Raros e fragmentos', outro: 'Outros' });

/**
 * Lê o histórico de shinies (arquivo .jsonl compartilhado entre as contas) e conta os desta conta.
 * Só o fim do arquivo é lido, para não pesar com meses de histórico.
 */
export function readShinyHistory(filePath, nick, { nowMs = Date.now(), limit = 15 } = {}) {
    const out = { caughtTotal: 0, caughtToday: 0, caughtWeek: 0, serverToday: 0, recent: [] };
    if (!filePath || !existsSync(filePath)) return out;
    let text = '';
    try {
        const fd = openSync(filePath, 'r');
        try {
            const size = fstatSync(fd).size;
            const start = Math.max(0, size - SHINY_HISTORY_TAIL_BYTES);
            const buf = Buffer.alloc(size - start);
            readSync(fd, buf, 0, buf.length, start);
            text = buf.toString('utf8');
            if (start > 0) text = text.slice(text.indexOf('\n') + 1);
        } finally {
            closeSync(fd);
        }
    } catch {
        return out;
    }
    const me = String(nick || '').trim().toLowerCase();
    const brtDay = (ts) => new Date(ts - 3 * 3600_000).toISOString().slice(0, 10);
    const today = brtDay(nowMs);
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const ts = num(row.ts);
        const sameDay = ts && brtDay(ts) === today;
        if (sameDay) out.serverToday += 1;
        const mine = row.own && me && String(row.trainer || '').trim().toLowerCase() === me;
        if (!mine || row.egg) continue;
        out.caughtTotal += 1;
        if (sameDay) out.caughtToday += 1;
        if (ts && nowMs - ts < 7 * 86_400_000) out.caughtWeek += 1;
        out.recent.push({ ts, name: row.name, level: row.level ?? null, hunt: row.hunt || '', spriteDex: row.spriteDex ?? null });
    }
    out.recent = out.recent.slice(-limit).reverse();
    return out;
}

const STAT_KEYS = Object.freeze(['hp', 'atk', 'def', 'spAtk', 'spDef', 'speed']);
const POT_BONUS = Object.freeze([0, 0.05, 0.1, 0.25, 1]);
const Q_EXP = Object.freeze({ hp: 0.95, atk: 0.8, def: 0.8, spAtk: 0.8, spDef: 0.8, speed: 0.95 });

/** Status reais do Pokémon como o jogo manda (objeto stats); null se o jogo não mandou. */
export function realStats(p) {
    const st = p?.stats && typeof p.stats === 'object' ? p.stats : null;
    if (!st) return null;
    const out = {};
    let any = false;
    for (const k of STAT_KEYS) {
        const v = Number(st[k] ?? (k === 'speed' ? st.spe ?? st.vel : undefined));
        out[k] = Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
        if (out[k] > 0) any = true;
    }
    return any ? out : null;
}

function ivsOf(p) {
    const raw = p?.ivs && typeof p.ivs === 'object' ? p.ivs : null;
    if (!raw) return null;
    const out = {};
    for (const k of STAT_KEYS) out[k] = num(raw[k] ?? (k === 'speed' ? raw.spe ?? raw.vel : undefined));
    return out;
}

/**
 * Status estimados pela mesma conta do jogo (base da espécie + 2×IV, qualidade, potência, shiny e refino),
 * proporcionais ao nível. Usado só quando o jogo não mandou os status do Pokémon.
 */
export function estimateStats(p, bases) {
    if (!bases) return null;
    const lv = Math.max(1, num(p?.level ?? p?.nivel, 1));
    const ivs = ivsOf(p);
    const ivTotal = num(p?.iv ?? p?.ivTotal, ivs ? STAT_KEYS.reduce((s, k) => s + ivs[k], 0) : 96);
    const q = Math.min(1.8, Math.max(0.8, num(p?.quality ?? p?.qualidade, 1) || 1));
    const pot = Math.min(5, Math.max(1, Math.round(num(p?.potencia, 1) || 1)));
    const mult = (1 + POT_BONUS[pot - 1]) * (p?.shiny ? 3 : 1);
    const ref = p?.refino && typeof p.refino === 'object' ? p.refino : {};
    const out = {};
    for (const k of STAT_KEYS) {
        const iv = ivs ? ivs[k] : ivTotal / 6;
        const base = num(bases[k], 60) + Math.max(0, Math.floor(num(ref[k])));
        out[k] = Math.max(1, Math.round((base + 2 * iv) * (q ** Q_EXP[k]) * mult * (lv / 100 + 0.05)));
    }
    return out;
}

/**
 * Força do Pokémon a partir dos status (não só do nível): soma dos status reais, com o HP
 * pesando como no combate (vida) e o melhor ataque (físico ou especial) contando dobrado.
 * Dois Charizard de nível 300 e 200: o de 200 com P5 e IV alto pode sair mais forte.
 */
export function powerOf(stats) {
    if (!stats) return 0;
    const atk = Math.max(stats.atk, stats.spAtk);
    return Math.round(stats.hp + atk * 2 + Math.min(stats.atk, stats.spAtk) * 0.25 + stats.def + stats.spDef + stats.speed);
}

/**
 * Lista de todos os Pokémon da conta para a caixa do app (arrastar para a equipe, vender, evoluir e ver a ficha).
 * @returns {Array<{id, sp, n, l, s, d, loc, slot, hp, st, est, f, iv, ivs, p, q, nt, ty, rf}>}
 */
export function buildPokemonBox(state, { speciesName = () => null, spriteDex = () => null, locationOf = () => 'depot', speciesInfo = () => null, max = BOX_MAX } = {}) {
    const list = [];
    for (const p of Array.isArray(state?.pokemons) ? state.pokemons : []) {
        if (!p || p.id == null) continue;
        const sp = p.speciesId != null ? Number(p.speciesId) : null;
        const name = pokemonName(p, sp != null ? speciesName(sp) : null);
        const hpMax = Math.max(1, num(p.maxHp, 1));
        let info = null;
        try { info = speciesInfo(p, sp) || null; } catch { info = null; }
        const real = realStats(p);
        const st = real || estimateStats(p, info?.bases || null);
        const ivs = ivsOf(p);
        const ivTotal = p.iv ?? p.ivTotal ?? (ivs ? STAT_KEYS.reduce((s, k) => s + ivs[k], 0) : null);
        const ref = p.refino && typeof p.refino === 'object'
            ? STAT_KEYS.reduce((s, k) => s + Math.max(0, Math.floor(num(p.refino[k]))), 0)
            : num(p.refino);
        list.push({
            id: p.id,
            sp,
            n: name,
            l: Math.max(1, num(p.level ?? p.nivel, 1)),
            s: Boolean(p.shiny),
            d: spriteDex(sp, name) || null,
            loc: locationOf(p),
            slot: p.slot != null ? Number(p.slot) : null,
            hp: p.slot != null && p.maxHp != null ? Math.max(0, Math.min(100, Math.round((num(p.hp) / hpMax) * 100))) : null,
            st: st || null,
            est: !real && Boolean(st),
            f: powerOf(st),
            iv: ivTotal != null && Number.isFinite(Number(ivTotal)) ? Number(ivTotal) : null,
            ivs,
            p: p.potencia != null ? Math.max(1, Math.min(5, Math.round(num(p.potencia, 1)))) : null,
            q: p.quality ?? p.qualidade ?? null,
            nt: info?.nota != null && Number.isFinite(Number(info.nota)) ? Number(info.nota) : null,
            ty: Array.isArray(info?.types) ? info.types.filter(Boolean) : [],
            rf: ref || 0,
            mega: Boolean(p.mega || p.isMega),
        });
    }
    const rank = { equipe: 0, colecao: 1, depot: 2 };
    list.sort((a, b) => ((rank[a.loc] ?? 3) - (rank[b.loc] ?? 3)) || ((a.slot ?? 99) - (b.slot ?? 99)) || (Number(b.s) - Number(a.s)) || (b.l - a.l) || a.n.localeCompare(b.n));
    return list.slice(0, max);
}

/**
 * Plano para deixar a equipe igual à desejada. Valida os ids e devolve os comandos team.move em ordem.
 * @param {Array<object>} pokemons Lista do estado do jogo.
 * @param {Array<string|number|null>} desired Ids por vaga (0..TEAM_MAX-1). null = manter como está.
 * @returns {{ ok: boolean, error?: string, moves: Array<{pokemonId, slot}>, desired: Array }}
 */
export function planTeamChange(pokemons, desired) {
    const list = Array.isArray(pokemons) ? pokemons.filter((p) => p && p.id != null) : [];
    const byId = new Map(list.map((p) => [String(p.id), p]));
    if (!Array.isArray(desired) || !desired.length) return { ok: false, error: 'Monte a equipe antes de aplicar.', moves: [], desired: [] };
    const wanted = desired.slice(0, TEAM_MAX).map((v) => (v == null || v === '' ? null : String(v)));
    const seen = new Set();
    for (const id of wanted) {
        if (id == null) continue;
        if (!byId.has(id)) return { ok: false, error: 'Um dos Pokémon escolhidos não está mais na conta. Atualize e tente de novo.', moves: [], desired: wanted };
        if (seen.has(id)) return { ok: false, error: 'O mesmo Pokémon está em duas vagas.', moves: [], desired: wanted };
        seen.add(id);
    }
    if (!seen.size) return { ok: false, error: 'A equipe precisa de pelo menos um Pokémon.', moves: [], desired: wanted };
    const cap = teamCapacity(list);
    if (wanted.some((id, slot) => id != null && slot >= cap)) return { ok: false, error: `A equipe do jogo tem ${cap} vagas. Tire um Pokémon antes de pôr outro.`, moves: [], desired: wanted };
    const current = new Map();
    for (const p of list) if (p.slot != null) current.set(Number(p.slot), String(p.id));
    const moves = [];
    wanted.forEach((id, slot) => {
        if (id == null || current.get(slot) === id) return;
        moves.push({ pokemonId: byId.get(id).id, slot });
    });
    return { ok: true, moves, desired: wanted };
}

/** Confere se a equipe atual já bate com a desejada (para o app mostrar "aplicado"). */
export function teamMatches(pokemons, desired) {
    const current = new Map();
    for (const p of Array.isArray(pokemons) ? pokemons : []) if (p && p.slot != null) current.set(Number(p.slot), String(p.id));
    return (Array.isArray(desired) ? desired : []).every((id, slot) => id == null || current.get(slot) === String(id));
}

/**
 * Valida um anúncio no mercado e monta o comando do jogo.
 * Pokémon da equipe não pode ser anunciado (o jogo recusaria e a conta ficaria sem lutar).
 */
export function buildMarketListing(payload, state) {
    const tipo = payload?.tipo === 'pokemon' ? 'pokemon' : payload?.tipo === 'item' ? 'item' : null;
    const preco = Math.round(num(payload?.preco));
    const moeda = payload?.moeda === 'orb' ? 'orb' : 'gold';
    const dias = Math.max(1, Math.min(30, Math.round(num(payload?.dias, 3)) || 3));
    if (!tipo) return { ok: false, error: 'Escolha um item ou Pokémon.' };
    if (!(preco >= 1)) return { ok: false, error: 'Informe o preço.' };
    if (tipo === 'pokemon') {
        const pk = (state?.pokemons || []).find((p) => p && String(p.id) === String(payload?.id));
        if (!pk) return { ok: false, error: 'Esse Pokémon não está mais na conta.' };
        if (pk.slot != null) return { ok: false, error: 'Tire o Pokémon da equipe antes de vender.' };
        return { ok: true, frame: { t: 'market.criar', tipo: 'pokemon', pokemonId: pk.id, casaId: null, bicicletaId: null, qtd: 1, preco, moeda, dias } };
    }
    const itemId = Math.floor(num(payload?.id));
    const have = num(state?.items?.[itemId] ?? state?.items?.[String(itemId)]);
    const qtd = Math.max(1, Math.floor(num(payload?.qtd, 1)));
    if (!(itemId > 0) || have < 1) return { ok: false, error: 'Você não tem esse item.' };
    if (qtd > have) return { ok: false, error: `Você só tem ${have}.` };
    return { ok: true, frame: { t: 'market.criar', tipo: 'item', itemId, pokemonId: null, casaId: null, bicicletaId: null, qtd, preco, moeda, dias } };
}

/** Quanto entra no bolso depois da taxa do mercado (10% gold, 15% gemas). */
export function marketNet(price, currency = 'gold') {
    const fee = currency === 'orb' ? 0.15 : 0.10;
    return Math.max(0, Math.floor(num(price) * (1 - fee)));
}

/**
 * Ficha completa da conta para o app.
 * @param {object} input Estado do jogo, snapshot do controlador e funções de nome/sprite/preço.
 */
export function buildAppSheet({
    account = 1,
    snap = null,
    state = null,
    speciesName = () => null,
    spriteDex = () => null,
    itemName = (id) => `Item #${id}`,
    marketFloor = () => null,
    evolutions = [],
    shinyHistory = null,
    shop = { ballPrices: {}, itemPrices: {}, itemIds: [] },
    reserve = 0,
    listDays = 3,
    nowMs = Date.now(),
} = {}) {
    const st = state || {};
    const pokemons = Array.isArray(st.pokemons) ? st.pokemons.filter((p) => p && p.id != null) : [];
    const teamIds = new Set();
    const team = pokemons
        .filter((p) => p.slot != null)
        .sort((a, b) => num(a.slot) - num(b.slot))
        .map((p) => {
            teamIds.add(String(p.id));
            const sp = p.speciesId != null ? Number(p.speciesId) : null;
            const name = pokemonName(p, sp != null ? speciesName(sp) : null);
            const hpMax = Math.max(1, num(p.maxHp, 1));
            return {
                id: p.id,
                slot: Number(p.slot),
                speciesId: sp,
                name,
                spriteDex: spriteDex(sp, name) || null,
                level: Math.max(1, num(p.level ?? p.nivel, 1)),
                shiny: Boolean(p.shiny),
                hpPct: p.maxHp != null ? Math.max(0, Math.min(100, Math.round((num(p.hp) / hpMax) * 100))) : null,
                active: st.activeId != null && String(st.activeId) === String(p.id),
                dead: Boolean(p.morto) || (p.maxHp != null && num(p.hp) <= 0),
            };
        });

    const shinyOwned = pokemons
        .filter((p) => p.shiny)
        .map((p) => {
            const sp = p.speciesId != null ? Number(p.speciesId) : null;
            const name = pokemonName(p, sp != null ? speciesName(sp) : null);
            return { id: p.id, name, level: Math.max(1, num(p.level ?? p.nivel, 1)), spriteDex: spriteDex(sp, name) || null, inTeam: p.slot != null };
        })
        .sort((a, b) => b.level - a.level);

    const stats = snap?.stats || {};
    const hist = shinyHistory || { caughtTotal: 0, caughtToday: 0, caughtWeek: 0, serverToday: 0, recent: [] };

    // Mochila: bolas à parte, o resto agrupado.
    const balls = [1, 2, 3, 4, 5].map((id) => ({ id, name: BALL_NAMES[id], qty: num(st.balls?.[id]) }));
    const groups = { cura: [], pedra: [], raro: [], outro: [] };
    for (const [rawId, rawQty] of Object.entries(st.items || {})) {
        const qty = num(typeof rawQty === 'object' && rawQty ? rawQty.qtd ?? rawQty.qty : rawQty);
        const id = Number(rawId);
        if (!(qty > 0) || !Number.isFinite(id)) continue;
        const name = itemName(id) || `Item #${id}`;
        const floor = marketFloor(id);
        groups[itemGroup(id, name)].push({ id, name, qty, floor: floor ?? null });
    }
    const inventory = {
        balls,
        groups: Object.entries(groups)
            .filter(([, items]) => items.length)
            .map(([key, items]) => ({ key, label: GROUP_LABELS[key], items: items.sort((a, b) => a.name.localeCompare(b.name)) })),
    };

    const evo = (Array.isArray(evolutions) ? evolutions : []).map((e) => {
        const pk = pokemons.find((p) => String(p.id) === String(e.pokemonId));
        const sp = pk?.speciesId != null ? Number(pk.speciesId) : null;
        return {
            pokemonId: e.pokemonId,
            alvoId: e.alvoId,
            fromName: e.fromName,
            toName: e.toName,
            level: e.currentLevel,
            requiredLevel: e.requiredLevel,
            ready: Boolean(e.ready),
            stoneNeeded: e.stoneNeeded || null,
            newInDex: Boolean(e.newInDex),
            inTeam: teamIds.has(String(e.pokemonId)),
            shiny: Boolean(pk?.shiny),
            spriteDex: spriteDex(sp, e.fromName) || null,
            toSpriteDex: spriteDex(e.alvoId, e.toName) || null,
        };
    });
    evo.sort((a, b) => (Number(b.ready) - Number(a.ready)) || (Number(b.inTeam) - Number(a.inTeam)) || (Number(b.newInDex) - Number(a.newInDex)) || (b.level - a.level));

    const shopLines = [
        ...[1, 2, 3, 4].map((id) => ({ kind: 'ball', id, name: BALL_NAMES[id], price: num(shop.ballPrices?.[id]), have: num(st.balls?.[id]) })),
        ...(shop.itemIds || []).map((id) => ({ kind: 'item', id, name: itemName(id) || `Item #${id}`, price: num(shop.itemPrices?.[id]), have: num(st.items?.[id]) })),
    ].filter((l) => l.price > 0);

    const own = snap?.gameIntel?.ownListings || {};
    const listings = (Array.isArray(own.listings) ? own.listings : []).map((l) => ({
        id: l.id,
        name: l.name,
        kind: l.kind,
        qty: l.qty || 1,
        price: l.price,
        currency: l.currency,
        net: l.currentNet ?? marketNet(l.price, l.currency),
        floor: l.floorPrice ?? null,
        undercut: Boolean(l.undercut),
        suggestedPrice: l.suggestedPrice ?? null,
        expiresAt: l.expiresAt ?? null,
    }));

    const advice = snap?.assistant?.advice;
    const tips = (Array.isArray(advice?.items) ? advice.items : []).slice(0, 6).map((i) => ({
        id: i.id,
        title: i.title,
        detail: i.detail || '',
        now: i.prio === 1,
        action: i.action && typeof i.action.name === 'string' ? { name: i.action.name, payload: i.action.payload || {}, label: i.action.label || 'Fazer' } : null,
    }));

    const logs = (Array.isArray(snap?.logs) ? snap.logs : []).slice(-25).reverse().map((l) => ({ ts: l.ts || null, kind: l.kind || 'info', text: String(l.text || '').slice(0, 200) }));

    return {
        ok: true,
        account,
        at: nowMs,
        trainer: {
            nick: st.nick || snap?.trainer?.nick || null,
            level: num(st.level),
            gold: num(st.gold),
            diamonds: num(st.diamonds),
            orbs: num(st.orbs),
            vip: Boolean(st.loja?.vip),
        },
        team,
        teamMax: teamCapacity(pokemons),
        collection: { total: pokemons.length, shinies: shinyOwned.length, pokedex: Object.keys(st.pokedex || {}).length },
        shinies: {
            session: { seen: num(stats.shiniesSeen), caught: num(stats.shiniesCaptured), missed: num(stats.shiniesMissed) },
            allTime: { caught: hist.caughtTotal, today: hist.caughtToday, week: hist.caughtWeek, serverToday: hist.serverToday },
            owned: shinyOwned.slice(0, 60),
            recentCaught: hist.recent.length ? hist.recent : (snap?.ownShinies || []).map((s) => ({ ts: s.ts, name: s.name, level: s.level, hunt: s.hunt, spriteDex: s.spriteDex })),
            missed: (snap?.missedShinies || []).map((s) => ({ ts: s.ts, name: s.name, level: s.level, hunt: s.hunt })),
        },
        stats: {
            uptimeSec: num(stats.uptimeSec),
            kills: num(stats.kills),
            captures: num(stats.captures),
            xpPerHour: num(stats.xpPerHour),
            goldPerHour: num(stats.netGoldPerHour),
            killsPerMin: num(stats.killsPerMin),
            deaths: num(stats.playerDeaths),
            drops: num(stats.dropsTotal),
            rareDrops: num(stats.rareDropsCount),
        },
        inventory,
        stones: { needed: Array.isArray(snap?.assistant?.stones) ? snap.assistant.stones.slice(0, 8) : [] },
        evolutions: evo.slice(0, 60),
        shop: { gold: num(st.gold), reserve: num(reserve), lines: shopLines },
        market: {
            listings,
            undercutCount: listings.filter((l) => l.undercut).length,
            listDays: Math.max(1, Math.min(30, num(listDays, 3))),
            sniper: {
                enabled: Boolean(snap?.sniper?.enabled),
                rules: (snap?.sniper?.rules || []).filter((r) => r.enabled !== false).length,
                hits: (snap?.sniper?.recentHits || []).slice(0, 8).map((h) => ({ ts: h.ts, name: h.itemName || h.speciesName || 'Item', qty: h.qty || 1, price: h.price, currency: h.currency, bought: Boolean(h.bought) })),
            },
        },
        tips,
        logs,
    };
}

// ---------------------------------------------------------------------------------------------------
// Alertas e histórico de hunts (rodam no PC; o app busca de tempos em tempos e vira notificação).

const DOWN_STATUSES = new Set(['error', 'disconnected', 'stopped']);

/**
 * Observa as contas e gera alertas: shiny capturado ou que escapou, conta que caiu e voltou,
 * troca de hunt que falhou, nível do treinador. Também guarda o histórico de hunts de cada conta.
 */
export function createAppWatcher({ now = Date.now, historyPath = null } = {}) {
    const boot = randomBytes(4).toString('hex');
    const accounts = new Map();
    const events = [];
    let nextId = 1;
    let history = {};
    if (historyPath) {
        try {
            const parsed = JSON.parse(readFileSync(historyPath, 'utf8'));
            if (parsed && typeof parsed === 'object') history = parsed;
        } catch { /* sem histórico ainda */ }
    }
    const saveHistory = () => {
        if (!historyPath) return;
        try { writeFileSync(historyPath, JSON.stringify(history), 'utf8'); } catch { /* opcional */ }
    };

    const push = (account, nick, kind, title, text, important) => {
        events.push({ id: nextId++, ts: now(), account, nick: nick || `Conta ${account}`, kind, title, text, important: Boolean(important) });
        while (events.length > EVENTS_MAX) events.shift();
    };

    const trackHunt = (account, panel) => {
        if (!panel.hasSession) return;
        const list = Array.isArray(history[account]) ? history[account] : (history[account] = []);
        const open = list[0] && !list[0].to ? list[0] : null;
        const name = panel.hunt && panel.hunt !== 'Centro Pokémon' ? panel.hunt : null;
        if (!panel.running || !name) {
            if (open && !panel.running) {
                open.to = now();
                saveHistory();
            }
            return;
        }
        if (open && open.name === name) return;
        if (open) open.to = now();
        list.unshift({ name, slug: panel.huntSlug || null, from: now(), to: null });
        if (list.length > HUNT_HISTORY_MAX) list.length = HUNT_HISTORY_MAX;
        saveHistory();
    };

    /**
     * @param {number} account
     * @param {object} panel Resumo da conta (buildPanelAccount).
     * @param {object|null} snap Snapshot leve do controlador (ownShinies, missedShinies).
     */
    const observe = (account, panel, snap) => {
        if (!panel) return;
        const prev = accounts.get(account);
        const own = Array.isArray(snap?.ownShinies) ? snap.ownShinies : [];
        const missed = Array.isArray(snap?.missedShinies) ? snap.missedShinies : [];
        const cur = {
            status: panel.status,
            running: Boolean(panel.running),
            hasSession: Boolean(panel.hasSession),
            level: num(panel.level),
            ownTs: num(own[0]?.ts),
            missedId: num(missed[0]?.id),
            moveKey: panel.huntMove ? `${panel.huntMove.slug}|${panel.huntMove.phase}` : '',
            downSince: prev?.downSince || null,
            wasDown: prev?.wasDown || false,
        };
        const nick = panel.nick;
        trackHunt(account, panel);
        if (!prev) {
            accounts.set(account, cur);
            return;
        }
        for (const s of own) {
            if (num(s.ts) <= prev.ownTs) break;
            push(account, nick, 'shiny', `✨ Shiny capturado: ${s.name}`, `${nick || `Conta ${account}`} pegou ${s.name}${s.level ? ` nv ${s.level}` : ''}${s.hunt ? ` em ${s.hunt}` : ''}.`, true);
        }
        for (const s of missed) {
            if (num(s.id) <= prev.missedId) break;
            push(account, nick, 'shiny-miss', `Shiny escapou: ${s.name}`, `${nick || `Conta ${account}`} viu ${s.name}${s.level ? ` nv ${s.level}` : ''} e não conseguiu capturar.`, true);
        }
        if (prev.running && !cur.running && cur.hasSession) {
            if (DOWN_STATUSES.has(cur.status)) {
                cur.wasDown = true;
                cur.downSince = now();
                push(account, nick, 'down', `⚠️ ${nick || `Conta ${account}`} parou`, `A conta está "${panel.statusLabel}". Abra o app para reconectar.`, true);
            } else if (cur.status === 'paused') {
                push(account, nick, 'paused', `${nick || `Conta ${account}`} pausou`, 'A conta foi pausada.', false);
            }
        } else if (!prev.running && cur.running) {
            if (prev.wasDown) push(account, nick, 'up', `✅ ${nick || `Conta ${account}`} voltou`, 'A conta voltou a caçar.', true);
            cur.wasDown = false;
            cur.downSince = null;
        }
        if (cur.level > prev.level && prev.level > 0) {
            push(account, nick, 'level', `${nick || `Conta ${account}`} subiu para o nível ${cur.level}`, 'Nível do treinador.', false);
        }
        if (cur.moveKey !== prev.moveKey && panel.huntMove) {
            if (panel.huntMove.phase === 'failed') push(account, nick, 'hunt-fail', 'Troca de hunt não deu certo', `${nick || `Conta ${account}`}: ${panel.huntMove.note || panel.huntMove.name}.`, true);
            else if (panel.huntMove.phase === 'done') push(account, nick, 'hunt', `Chegou em ${panel.huntMove.name}`, `${nick || `Conta ${account}`} já está caçando lá.`, false);
        }
        accounts.set(account, cur);
    };

    const since = (id, { importantOnly = false } = {}) => {
        const from = num(id);
        const list = events.filter((e) => e.id > from && (!importantOnly || e.important));
        return { boot, last: nextId - 1, events: list.slice(-50) };
    };

    return {
        boot,
        observe,
        since,
        huntHistory: (account) => (Array.isArray(history[account]) ? history[account].slice(0, HUNT_HISTORY_MAX) : []),
        recent: (n = 40) => events.slice(-n).reverse(),
    };
}

/** Endereço da rede Tailscale (100.64.0.0/10)? Fica liberado junto com a rede de casa. */
export function isTailscaleIpv4(ip) {
    const p = String(ip || '').split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    return p[0] === 100 && p[1] >= 64 && p[1] <= 127;
}
