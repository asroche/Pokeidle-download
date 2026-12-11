// Pedra de evolução: acha os Pokémon da equipe que já têm nível para evoluir mas não têm a pedra, e o lugar
// mais fácil e seguro para conseguir a pedra com a equipe atual (ou o preço no mercado, quando conhecido).
//
// Regra do jogo (docs/CONHECIMENTO-POKEIDLE.md): o selvagem dropa a pedra do próprio tipo, 0,2% no 1º estágio,
// 0,35% no 2º e 0,5% na forma final ou sem evolução. A chance por abate de cada hunt vem do analisador nativo
// (`stoneByType`), que já pondera as espécies da hunt.

import { evolutionTargets, stoneTypeFor, OUTLAND_POKE_MIN, OUTLAND_POKE_MAX } from '../evolution-plan.mjs';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** Quantas pedras daquele tipo a mochila tem (por id do item ou, sem id, pelo nome do tipo). */
function stonesInBag(items, stoneItemId, stoneType) {
    if (!items || typeof items !== 'object') return 0;
    if (stoneItemId != null) return num(items[stoneItemId] ?? items[String(stoneItemId)]);
    return num(items[stoneType]);
}

/**
 * Pokémon (da lista dada, normalmente a equipe) com nível suficiente para evoluir e sem a pedra na mochila.
 * @returns {Array<{ pokemonId, name, level, toName, requiredLevel, stoneType, stoneName, stoneItemId }>}
 */
export function findStoneBlockedEvolutions({ pokemons = [], byId = null, items = {}, pedras = null } = {}) {
    if (!(byId instanceof Map) || !Array.isArray(pokemons)) return [];
    const out = [];
    const seenTypes = new Set();
    for (const pk of pokemons) {
        if (!pk || pk.id == null) continue;
        const spId = num(pk.speciesId);
        if (spId >= OUTLAND_POKE_MIN && spId <= OUTLAND_POKE_MAX) continue;
        const esp = byId.get(spId);
        if (!esp) continue;
        const level = Math.max(1, num(pk.level ?? pk.nivel, 1));
        for (const target of evolutionTargets(esp, byId)) {
            const requiredLevel = num(target.nivel);
            if (level < requiredLevel) continue;
            const stoneType = stoneTypeFor(esp, target.esp);
            if (!stoneType) continue;
            const info = pedras?.[stoneType] ?? null;
            const stoneItemId = info?.itemId ?? null;
            if (stonesInBag(items, stoneItemId, stoneType) >= 1) continue;
            const key = `${pk.id}|${stoneType}`;
            if (seenTypes.has(key)) continue;
            seenTypes.add(key);
            out.push({
                pokemonId: pk.id,
                name: String(pk.apelido || pk.nome || pk.name || esp.name || `#${spId}`),
                level,
                toName: String(target.esp?.name || `#${target.pokeId}`),
                requiredLevel,
                stoneType,
                stoneName: info?.nome || `Pedra ${stoneType}`,
                stoneItemId,
            });
        }
    }
    return out;
}

/**
 * Melhores lugares para farmar a pedra de um tipo, só entre hunts seguras para a equipe e liberadas no nível.
 * @param {string} stoneType Tipo da pedra (FIRE, WATER...).
 * @param {Array<object>} hunts Lista do analisador nativo (com killsH, unsafe, level, stoneByType).
 * @returns {Array<{ slug, name, level, stonesH, hoursPerStone }>}
 */
export function rankStoneSpots(stoneType, hunts = [], { trainerLevel = 0, limit = 3 } = {}) {
    const type = String(stoneType || '').toUpperCase();
    if (!type || !Array.isArray(hunts)) return [];
    return hunts
        .filter((h) => h && !h.unsafe && (!trainerLevel || num(h.level) <= trainerLevel))
        .map((h) => {
            const pct = num(h.stoneByType?.[type]);
            const stonesH = (num(h.killsH) * pct) / 100;
            return { slug: String(h.slug), name: String(h.name ?? h.slug), level: num(h.level), stonesH, hoursPerStone: stonesH > 0 ? 1 / stonesH : Infinity };
        })
        .filter((h) => h.stonesH > 0)
        .sort((a, b) => (b.stonesH - a.stonesH) || (a.level - b.level))
        .slice(0, limit);
}

/** Junta as duas coisas: para cada pedra que falta, onde farmar e quanto custa no mercado. */
export function planStoneNeeds({ blocked = [], hunts = [], trainerLevel = 0, stonePrice = () => null } = {}) {
    const byType = new Map();
    for (const b of blocked) {
        if (!byType.has(b.stoneType)) byType.set(b.stoneType, { ...b, pokemons: [] });
        byType.get(b.stoneType).pokemons.push({ id: b.pokemonId, name: b.name, toName: b.toName, level: b.level });
    }
    return [...byType.values()].map((n) => ({
        stoneType: n.stoneType,
        stoneName: n.stoneName,
        stoneItemId: n.stoneItemId,
        pokemons: n.pokemons,
        spots: rankStoneSpots(n.stoneType, hunts, { trainerLevel }),
        marketPrice: n.stoneItemId != null ? stonePrice(n.stoneItemId) : null,
    }));
}

function fmtHours(h) {
    if (!Number.isFinite(h)) return 'muito tempo';
    if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
    return `${h < 10 ? h.toFixed(1).replace('.', ',') : Math.round(h)} h`;
}

/** Conselhos do Assistente para as pedras que faltam. */
export function adviseStones(input = {}) {
    const needs = Array.isArray(input.stoneNeeds) ? input.stoneNeeds : [];
    return needs.map((n) => {
        const who = n.pokemons.map((p) => `${p.name} → ${p.toName}`).join(', ');
        const best = n.spots[0] || null;
        const gold = num(input.gold);
        const reserve = num(input.reserve);
        const price = num(n.marketPrice);
        const canBuy = price > 0 && gold - price >= reserve;
        const parts = [];
        if (best) {
            const cur = input.hunt?.slug === best.slug;
            parts.push(`Lugar mais fácil e seguro com sua equipe: ${best.name} (nv ${best.level}), cerca de 1 pedra a cada ${fmtHours(best.hoursPerStone)}${cur ? ' (você já está lá)' : ''}.`);
            const others = n.spots.slice(1).map((s) => `${s.name} (${fmtHours(s.hoursPerStone)})`);
            if (others.length) parts.push(`Outras opções: ${others.join(', ')}.`);
        } else {
            parts.push('Nenhuma hunt segura liberada para o seu nível dropa essa pedra agora.');
        }
        if (price > 0) parts.push(canBuy ? `No mercado sai por uns ${Math.round(price).toLocaleString('pt-BR')} gold, o que cabe acima da sua reserva.` : `No mercado custa uns ${Math.round(price).toLocaleString('pt-BR')} gold.`);
        return {
            id: `stone-${n.stoneType}`,
            cat: 'time',
            prio: 2,
            title: `Falta ${n.stoneName} para evoluir: ${who}`,
            detail: parts.join(' '),
            action: best && input.hunt?.slug !== best.slug ? { name: 'set-hunt', payload: { slug: best.slug }, label: `Farmar em ${best.name}` } : undefined,
        };
    });
}
