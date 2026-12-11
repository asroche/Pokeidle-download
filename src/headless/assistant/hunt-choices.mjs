// Escolha de hunt por estilo (XP, gold, shiny ou pedra de um tipo), só entre hunts seguras para o Pokémon ativo e
// liberadas no nível do treinador. Usa o ranking do analisador nativo (xpPokemonH, ouroH, shinyH, killsH, stoneByType).

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

export const HUNT_STYLES = {
    xp: { label: 'XP', key: 'xpPokemonH' },
    ouro: { label: 'Gold', key: 'ouroH' },
    shiny: { label: 'Shiny', key: 'shinyH' },
    pedra: { label: 'Pedra', key: null },
};

export const STONE_TYPE_LABEL = {
    FIRE: 'Fogo', WATER: 'Água', GRASS: 'Planta', ELECTRIC: 'Elétrico', ICE: 'Gelo', ROCK: 'Pedra', GROUND: 'Terra',
    PSYCHIC: 'Psíquico', DARK: 'Sombrio', GHOST: 'Fantasma', FIGHTING: 'Lutador', POISON: 'Veneno', BUG: 'Inseto',
    FLYING: 'Voador', NORMAL: 'Normal', DRAGON: 'Dragão', STEEL: 'Aço', FAIRY: 'Fada',
};

const fmtInt = (n) => Math.round(num(n)).toLocaleString('pt-BR');

/** " · 3 golpes/abate" quando o ranking sabe o dano do seu Pokémon. */
function golpesText(h) {
    const g = num(h?.golpesPorAbate, 0);
    if (!g) return '';
    return g <= 1.05 ? ' · 1 golpe' : ` · ~${g.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} golpes`;
}

/** "a cada ~25 min", "a cada ~3,5 h" ou "muito raro". */
export function everyText(perHour) {
    const h = num(perHour);
    if (h <= 0) return 'muito raro';
    const hours = 1 / h;
    if (hours > 500) return 'muito raro';
    if (hours < 1) return `a cada ~${Math.max(1, Math.round(hours * 60))} min`;
    return `a cada ~${hours.toLocaleString('pt-BR', { maximumFractionDigits: hours < 10 ? 1 : 0 })} h`;
}

/**
 * Lista de hunts para um estilo, melhor primeiro.
 * @param {object} opts
 * @param {Array<object>} opts.ranking Ranking do analisador nativo.
 * @param {'xp'|'ouro'|'shiny'|'pedra'} [opts.style]
 * @param {string|null} [opts.stoneType] Tipo da pedra (FIRE...). Sem tipo, usa o primeiro que dá para farmar.
 * @param {number} [opts.trainerLevel]
 * @param {object|null} [opts.pedras] welcome.pedrasEvolucao (nome da pedra por tipo).
 * @param {string|null} [opts.currentSlug]
 * @param {number} [opts.limit]
 */
export function buildHuntChoices({ ranking = [], style = 'xp', stoneType = null, trainerLevel = 0, pedras = null, currentSlug = null, limit = 8, calibration = null } = {}) {
    const st = HUNT_STYLES[style] ? style : 'xp';
    const lv = num(trainerLevel);
    const all = (Array.isArray(ranking) ? ranking : []).filter((h) => h && h.slug && (!lv || num(h.level) <= lv));
    const safe = all.filter((h) => !h.unsafe);
    const hiddenUnsafe = all.length - safe.length;

    const stoneTypes = [];
    const seen = new Set();
    for (const h of safe) {
        for (const [type, pct] of Object.entries(h.stoneByType || {})) {
            if (num(pct) > 0 && !seen.has(type)) {
                seen.add(type);
                stoneTypes.push({ type, label: STONE_TYPE_LABEL[type] || type, stoneName: pedras?.[type]?.nome || null });
            }
        }
    }
    stoneTypes.sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));

    let items = [];
    let pickedType = null;
    if (st === 'pedra') {
        pickedType = stoneType && seen.has(String(stoneType).toUpperCase()) ? String(stoneType).toUpperCase() : (stoneTypes[0]?.type || null);
        if (pickedType) {
            items = safe
                .map((h) => ({ h, v: (num(h.killsH) * num(h.stoneByType?.[pickedType])) / 100 }))
                .filter((x) => x.v > 0)
                .sort((a, b) => (b.v - a.v) || (num(a.h.level) - num(b.h.level)))
                .map(({ h, v }) => ({ h, v, text: `1 pedra ${everyText(v)}` }));
        }
    } else {
        const key = HUNT_STYLES[st].key;
        items = safe
            .filter((h) => (st === 'shiny' ? h.area !== 'outland' : true))
            .map((h) => ({ h, v: num(h[key]) }))
            .filter((x) => x.v > 0)
            .sort((a, b) => (b.v - a.v) || (num(b.h.xpPokemonH) - num(a.h.xpPokemonH)))
            .map(({ h, v }) => ({
                h,
                v,
                text: (st === 'xp' ? `~${fmtInt(v)} XP/h` : st === 'ouro' ? `~${fmtInt(v)} gold/h` : `1 shiny ${everyText(v)}`) + golpesText(h),
            }));
    }

    const list = items.slice(0, Math.max(1, limit)).map(({ h, v, text }, i) => ({
        slug: String(h.slug),
        name: String(h.name ?? h.slug),
        level: num(h.level),
        value: v,
        valueText: text,
        recommended: i === 0,
        current: currentSlug != null && String(currentSlug) === String(h.slug),
    }));

    const typeLabel = pickedType ? (STONE_TYPE_LABEL[pickedType] || pickedType) : '';
    const why = {
        xp: 'Mais XP por hora de verdade: a conta usa o dano do seu Pokémon ativo em cada selvagem (quantos golpes ele precisa), sem risco de morrer.',
        ouro: 'Mais gold por hora, sem risco para o seu Pokémon ativo.',
        shiny: 'Mais abates e capturas por hora = mais chance de shiny. Outland não tem shiny.',
        pedra: pickedType ? `Onde caem mais pedras de ${typeLabel}: selvagens do tipo ${typeLabel} com muitos abates por hora.` : 'Nenhuma hunt segura dropa pedra agora.',
    }[st];

    const src = calibration?.source || [];
    const calibNote = src.includes('abates')
        ? `Ajustada pelo que o seu Pokémon matou de verdade (${num(calibration?.obs?.kills)} abates nesta hunt).`
        : src.includes('hp') ? 'Ajustada pelo HP dos selvagens que o bot está vendo no campo.' : '';
    return {
        calibNote,
        style: st,
        stoneType: pickedType,
        stoneTypes,
        items: list,
        why,
        hiddenUnsafe,
        empty: list.length ? null : (all.length ? 'Nenhuma hunt segura para isso com o seu Pokémon ativo.' : 'O bot ainda não recebeu a lista de hunts. Conecte a conta e espere alguns segundos.'),
    };
}
