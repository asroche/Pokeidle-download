// Monta o retrato de uma conta para o Assistente a partir do estado bruto do jogo e das estatísticas da sessão.
// Fica separado do advisor para os conselhos poderem ser testados com retratos simples.

import {
    DEFAULT_BALL_PRICES, DEFAULT_ITEM_PRICES, ITEM_IDS, POTION_NAMES, computeIncubatorStatus, computePassStatus,
    getSeasonalDayKey, resolveRestockBallId, resolveRestockPotionId,
} from '../protocol-engine.mjs';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** O Prey do dia ainda tem cartela para rolar ou espécie para escolher. */
export function preyPending(state, nowMs = Date.now()) {
    const auto = state?.automation;
    if (!auto) return false;
    const dia = getSeasonalDayKey(nowMs);
    const prey = auto.prey?.dia === dia ? auto.prey : null;
    if (!prey) return true;
    const c = prey.cartelas?.[0] || null;
    if (!c || (!c.bonus && !Array.isArray(c.lista))) return true;
    return Array.isArray(c.lista) && c.lista.length > 0 && c.pk == null;
}

function typesOf(pk, speciesById) {
    if (Array.isArray(pk?.tipos) && pk.tipos.length) return pk.tipos.map(String);
    const esp = speciesById?.get?.(Number(pk?.speciesId)) || speciesById?.[pk?.speciesId] || null;
    return [esp?.type1, esp?.type2].filter(Boolean).map(String);
}

function hpPct(pk) {
    const max = num(pk?.maxHp ?? pk?.hpMax);
    if (!(max > 0)) return null;
    return Math.max(0, Math.min(100, (num(pk?.hp) / max) * 100));
}

function describe(pk, state, catalog, speciesById) {
    const spId = num(pk?.speciesId, null);
    return {
        id: pk.id,
        name: pk.apelido || pk.nome || pk.name || (spId != null ? catalog?.pokemonNames?.[spId] : '') || `#${pk.id}`,
        level: num(pk.level ?? pk.nivel, 1),
        types: typesOf(pk, speciesById),
        hpPct: hpPct(pk),
        isActive: state?.activeId != null && String(state.activeId) === String(pk.id),
        isStarter: Boolean(pk.starter),
        shiny: Boolean(pk.shiny),
    };
}

/**
 * @param {object} p
 * @param {object} p.state Estado mesclado do jogo.
 * @param {object} p.catalog Catálogo do controlador (hunts, preços, nomes).
 * @param {object} p.config Configuração da conta.
 * @param {object} p.stats Estatísticas da sessão (kills, ballsThrown, heals...).
 * @param {number} p.uptimeMs Tempo da sessão.
 * @param {boolean} p.online Conectada ao jogo.
 * @param {Array<object>|null} p.ranking Ranking de hunts (analisador nativo ou /hunt).
 * @param {object|null} p.vote { available, remainingMs }.
 * @param {string|null} p.seasonalType Tipo do Dia Sazonal.
 * @param {Map|object|null} p.speciesById Índice de espécies (tipos).
 * @param {Array<object>} [p.evolutionsReady]
 * @param {object} [p.manual] Retrato da trava manual.
 * @param {number} [p.nowMs]
 */
export function buildAdvisorInput({
    state = null, catalog = {}, config = {}, stats = {}, uptimeMs = 0, online = false, ranking = null,
    vote = null, seasonalType = null, speciesById = null, evolutionsReady = [], manual = null, nowMs = Date.now(),
} = {}) {
    const pokes = Array.isArray(state?.pokemons) ? state.pokemons.filter((p) => p && p.id != null) : [];
    const teamRaw = pokes.filter((p) => p.slot != null).sort((a, b) => num(a.slot) - num(b.slot));
    const team = teamRaw.map((p) => describe(p, state, catalog, speciesById));
    const bench = pokes
        .filter((p) => p.slot == null && !p.anunciado && !p.noMercado)
        .sort((a, b) => num(b.level ?? b.nivel) - num(a.level ?? a.nivel))
        .slice(0, 40)
        .map((p) => describe(p, state, catalog, speciesById));
    const activeRaw = pokes.find((p) => state?.activeId != null && String(p.id) === String(state.activeId)) || null;
    const active = activeRaw ? describe(activeRaw, state, catalog, speciesById) : null;

    const trainerLevel = num(state?.level);
    const gold = num(state?.gold);
    const huntSlug = state?.huntSlug || null;
    const huntInfo = huntSlug ? catalog?.huntsBySlug?.[huntSlug] || null : null;
    const hunt = huntSlug ? { slug: huntSlug, name: huntInfo?.nome || catalog?.huntNames?.[huntSlug] || huntSlug, level: num(huntInfo?.nivel), area: huntInfo?.area || '' } : null;

    const pass = state?.passe ? computePassStatus(state.passe, trainerLevel, nowMs) : null;
    const incubator = state ? computeIncubatorStatus(state, nowMs) : null;

    const ballId = resolveRestockBallId(config, gold, hunt?.level || 0);
    const potionId = resolveRestockPotionId(state, config, catalog);
    const priceItem = (id) => num(catalog?.itemPrices?.[id] ?? DEFAULT_ITEM_PRICES[id]);

    const loja = state?.loja || {};
    const vip = loja.vip === true || num(loja.vipAte) > nowMs;
    const xs = state?.xpShare;
    const xpShare = xs && xs.casaId != null && Array.isArray(xs.slots)
        ? { free: xs.slots.filter((s) => !s || s.id == null).length, total: xs.slots.length }
        : null;

    const rankingList = Array.isArray(ranking) ? ranking.map((h) => ({
        slug: String(h.slug),
        name: String(h.name ?? h.nome ?? h.slug),
        level: num(h.level ?? h.nivel),
        area: h.area ?? catalog?.huntsBySlug?.[h.slug]?.area ?? '',
        // O ranking da extensão /hunt usa xpH/goldH; o analisador nativo usa xpPokemonH/ouroH.
        xpPokemonH: num(h.xpPokemonH ?? h.xpH),
        xpTreinadorH: num(h.xpTreinadorH ?? h.xpH),
        ouroH: num(h.ouroH ?? h.goldH),
        killsH: num(h.killsH),
        unsafe: Boolean(h.unsafe),
    })) : null;

    return {
        nowMs,
        online: Boolean(online),
        trainerLevel,
        gold,
        reserve: Math.max(0, num(config?.minGoldReserve)),
        objective: ['xp', 'ouro', 'drop'].includes(config?.assistantObjective) ? config.assistantObjective : 'xp',
        horizonHours: Math.max(1, Math.min(48, num(config?.assistantHorizonHours, 8))),
        preferredBallFixed: Boolean(config?.preferredBall && config.preferredBall !== 'auto'),
        active,
        team,
        bench,
        hunt,
        ranking: rankingList,
        seasonal: { type: seasonalType || state?.diaSazonal?.tipo || null },
        vip,
        xpShare,
        evolutionsReady: Array.isArray(evolutionsReady) ? evolutionsReady : [],
        stats: {
            hours: Math.max(0, num(uptimeMs) / 3_600_000),
            kills: num(stats.kills),
            deaths: num(stats.playerDeaths),
            ballsThrown: num(stats.ballsThrown),
            captures: num(stats.captures),
            potionsUsed: num(stats.heals),
            revivesUsed: num(stats.revivesUsed),
            goldGained: num(stats.goldGained),
            spentGold: num(stats.spentGold),
            xpTrainerGained: num(stats.xpTrainerGained),
        },
        stock: { balls: state?.balls || {}, items: state?.items || {} },
        purchase: {
            ballId,
            ballPrice: num(catalog?.ballPrices?.[ballId] ?? DEFAULT_BALL_PRICES[ballId]),
            potionId,
            potionName: catalog?.itemNames?.[potionId] || POTION_NAMES[potionId] || `Poção #${potionId}`,
            potionPrice: priceItem(potionId),
            reviveId: ITEM_IDS.REVIVE,
            reviveName: 'Revive',
            revivePrice: priceItem(ITEM_IDS.REVIVE),
            restockRevive: config?.restockRevive !== false,
            targetBalls: num(config?.targetBalls, 50),
            targetPotions: config?.restockSmallPotion === false ? 0 : num(config?.targetPotions, 40),
            targetRevives: num(config?.targetRevives, 10),
        },
        daily: {
            passClaimable: Boolean(pass?.canClaim),
            passLocked: trainerLevel < 10,
            preyAvailable: state ? preyPending(state, nowMs) : false,
            voteAvailable: Boolean(vote?.available),
            voteRemainingMs: num(vote?.remainingMs),
            incubatorFree: num(incubator?.freeSlots),
            incubatorEggs: num(incubator?.eggsInBag?.total),
            sacrificePts: num(state?.automation?.sacrificio?.pts),
            affiliatePending: Boolean(state?.afiliado?.pendente || num(state?.afiliado?.saldo ?? state?.afiliado?.gold) > 0),
        },
        manual: manual || { active: false },
    };
}
