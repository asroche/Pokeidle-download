// Mercado da Comunidade no app do celular: seus anúncios, itens à venda, anúncios de um item,
// vitrine de Pokémon e o comando de compra. Funções puras: o controlador guarda as respostas do jogo
// e o app lê por aqui.

const num = (v, d = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
};
const cur = (v) => (String(v ?? 'gold').toLowerCase() === 'orb' ? 'orb' : 'gold');

/** Taxa do mercado: 10% em gold, 15% em gemas. */
export const marketNetOf = (price, currency) => Math.floor(num(price) * (cur(currency) === 'orb' ? 0.85 : 0.9));

/** Anúncios guardados de uma resposta do jogo (aceita os nomes de campo que o jogo já usou). */
export function ownListingsFromFrame(m, myId = null) {
    if (!m || typeof m !== 'object') return null;
    if (Array.isArray(m.meusAnuncios)) return m.meusAnuncios;
    if (Array.isArray(m.meus)) return m.meus;
    const rowsOf = () => {
        for (const k of ['linhas', 'anuncios', 'lista', 'itens']) if (Array.isArray(m[k])) return m[k];
        return null;
    };
    if (m.aba === 'meus' || m.aba === 'meusAnuncios' || m.aba === 'minhas' || m.aba === 'meusItens') return rowsOf() || [];
    // Resposta com outro nome de aba: se todas as linhas são da própria conta, são os seus anúncios.
    if (myId != null && !['itens', 'item', 'vitrine'].includes(m.aba)) {
        const rows = rowsOf();
        if (rows && rows.length > 0 && rows.every((r) => r && r.vendedorId != null && Number(r.vendedorId) === Number(myId))) return rows;
    }
    return null;
}

/** Seus anúncios vistos na lista de um item (quando o jogo não mandou a aba dos seus). */
export function ownRowsFromItemCache(entries, myId) {
    if (myId == null) return [];
    const out = [];
    for (const [key, e] of entries) {
        const [itemId, moeda] = String(key).split(':');
        for (const r of Array.isArray(e?.linhas) ? e.linhas : []) {
            if (r && r.id != null && r.vendedorId != null && Number(r.vendedorId) === Number(myId)) out.push({ ...r, itemId: Number(itemId), moeda });
        }
    }
    return out;
}

/**
 * Seus anúncios com nome, quantidade, preço, quanto recebe e o menor preço do mercado.
 * @param {Array<object>} raw Lista do jogo.
 * @param {{ itemName?: Function, pokemonName?: Function, spriteDex?: Function, floorOf?: Function }} helpers
 */
export function normalizeOwnListings(raw, { itemName = () => null, pokemonName = () => null, spriteDex = () => null, floorOf = () => null } = {}) {
    const out = [];
    const seen = new Set();
    for (const l0 of Array.isArray(raw) ? raw : []) {
        const id = l0?.id ?? l0?.anuncioId ?? l0?.idAnuncio ?? l0?._id ?? null;
        if (!l0 || id == null || seen.has(String(id))) continue;
        seen.add(String(id));
        const l = { ...l0, id };
        const pk = l.pokemon || l.ficha || null;
        const speciesId = pk?.speciesId ?? pk?.pokeId ?? l.speciesId ?? l.pokeId ?? null;
        const isPokemon = l.tipo === 'pokemon' || pk != null || speciesId != null || l.pokemonId != null;
        const itemId = l.itemId ?? l.idItem ?? (isPokemon ? null : l.item?.id ?? null);
        const currency = cur(l.moeda ?? l.currency);
        const price = Math.max(0, num(l.preco ?? l.price));
        let name;
        if (isPokemon) {
            name = String(pk?.apelido || pk?.nome || pk?.name || l.nome || (speciesId != null ? pokemonName(Number(speciesId)) : '') || 'Pokémon');
        } else {
            name = String(l.itemNome || l.nome || l.item?.nome || (itemId != null ? itemName(Number(itemId)) : '') || `Item #${itemId ?? '?'}`);
        }
        const floor = floorOf({ itemId, currency, isPokemon });
        const level = isPokemon ? num(pk?.level ?? pk?.nivel ?? l.level ?? l.nivel, 0) || null : null;
        out.push({
            id: l.id,
            kind: isPokemon ? 'pokemon' : 'item',
            itemId: itemId != null ? Number(itemId) : null,
            name,
            level,
            shiny: Boolean(pk?.shiny ?? l.shiny),
            spriteDex: isPokemon && speciesId != null ? spriteDex(Number(speciesId), name) : null,
            qty: Math.max(1, num(l.qtd ?? l.quantidade ?? l.qty, 1)),
            price,
            currency,
            net: marketNetOf(price, currency),
            floor: floor != null && floor > 0 ? floor : null,
            undercut: floor != null && floor > 0 && price > floor,
            suggestedPrice: floor != null && floor > 1 && price > floor ? Math.max(1, floor >= 100 ? Math.min(floor - 1, Math.floor(floor * 0.99)) : floor - 1) : null,
            expiresAt: num(l.expiraEm ?? l.expiresAt ?? l.fim ?? l.ate, 0) || null,
        });
    }
    return out;
}

/** Itens com anúncio agora (resumo do jogo), com nome, menor preço em gold e em gemas. */
export function itemsForSale(resumo, { itemName = () => null, search = '', limit = 300 } = {}) {
    const term = String(search || '').trim().toLowerCase();
    const out = [];
    for (const [id, e] of Object.entries(resumo && typeof resumo === 'object' ? resumo : {})) {
        if (!e || !(num(e.anuncios) > 0)) continue;
        const name = String(itemName(Number(id)) || e.nome || `Item #${id}`);
        if (term && !name.toLowerCase().includes(term)) continue;
        out.push({
            id: Number(id),
            name,
            listings: num(e.anuncios),
            qty: num(e.qtd ?? e.quantidade, 0) || null,
            minGold: num(e.minGold, 0) || null,
            minOrb: num(e.minOrb, 0) || null,
        });
    }
    out.sort((a, b) => b.listings - a.listings || a.name.localeCompare(b.name));
    return out.slice(0, limit);
}

/** Anúncios de um item (aba 'item'), do mais barato para o mais caro, marcando os seus. */
export function itemListings(linhas, { myId = null, nowMs = Date.now() } = {}) {
    const out = [];
    for (const l of Array.isArray(linhas) ? linhas : []) {
        if (!l || l.id == null) continue;
        const price = num(l.preco);
        const qty = Math.max(0, Math.floor(num(l.qtd)));
        if (price <= 0 || qty <= 0) continue;
        const buyableAt = num(l.compravelEm, 0);
        out.push({
            id: l.id,
            price,
            qty,
            seller: String(l.vendedor || 'Jogador'),
            mine: myId != null && l.vendedorId != null && Number(l.vendedorId) === Number(myId),
            buyableAt: buyableAt > nowMs ? buyableAt : null,
        });
    }
    out.sort((a, b) => a.price - b.price);
    return out;
}

/** Vitrine de Pokémon (aba 'vitrine') com a ficha resumida de cada anúncio. */
export function pokemonListings(linhas, { myId = null, nowMs = Date.now(), pokemonName = () => null, spriteDex = () => null, notaOf = () => null } = {}) {
    const out = [];
    for (const l of Array.isArray(linhas) ? linhas : []) {
        if (!l || l.id == null) continue;
        const f = l.ficha && typeof l.ficha === 'object' ? l.ficha : {};
        const sp = num(f.speciesId ?? f.pokeId ?? l.speciesId ?? l.especieId, 0) || null;
        const name = String(f.apelido || f.nome || l.nome || (sp ? pokemonName(sp) : '') || 'Pokémon');
        const ivs = f.ivs && typeof f.ivs === 'object' ? Object.values(f.ivs).map(Number).filter(Number.isFinite) : [];
        const iv = f.ivTotal ?? f.iv ?? (ivs.length === 6 ? ivs.reduce((s, v) => s + v, 0) : null);
        let nota = f.nota ?? l.nota ?? null;
        if (nota == null) {
            try { nota = notaOf({ ...f, iv }, sp); } catch { nota = null; }
        }
        const buyableAt = num(l.compravelEm, 0);
        out.push({
            id: l.id,
            name,
            sp,
            spriteDex: sp ? spriteDex(sp, name) : null,
            level: num(f.level ?? f.nivel ?? l.level ?? l.nivel, 0) || null,
            shiny: Boolean(f.shiny ?? l.shiny),
            potencia: f.potencia != null ? num(f.potencia) : null,
            quality: f.quality ?? f.qualidade ?? null,
            iv: iv != null && Number.isFinite(Number(iv)) ? Number(iv) : null,
            nota: nota != null && Number.isFinite(Number(nota)) ? Number(nota) : null,
            price: num(l.preco),
            currency: cur(l.moeda),
            seller: String(l.vendedor || 'Jogador'),
            mine: myId != null && l.vendedorId != null && Number(l.vendedorId) === Number(myId),
            buyableAt: buyableAt > nowMs ? buyableAt : null,
        });
    }
    return out;
}

/** Busca de Pokémon na vitrine (mesmos campos que o jogo usa no filtro do Mercado). */
export function buildVitrineQuery(q = {}) {
    const lvMin = Math.max(1, Math.floor(num(q.nivelMin, 1)) || 1);
    const lvMax = Math.max(0, Math.floor(num(q.nivelMax, 0)));
    const priceMax = Math.max(0, Math.floor(num(q.precoMax, 0)));
    return {
        t: 'market.listar',
        tipo: 'pokemon',
        moeda: cur(q.moeda),
        busca: String(q.busca || '').slice(0, 40),
        ordem: q.ordem === 'caros' || q.ordem === 'recentes' ? q.ordem : 'baratos',
        criterios: [],
        elementos: [],
        tiposUnidos: true,
        categoria: '',
        soShiny: Boolean(q.soShiny),
        soP5: Boolean(q.soP5),
        soMega: false,
        soLendario: false,
        soTmElemental: false,
        soTmAoe: false,
        semOutland: false,
        nivelMin: String(lvMin),
        nivelMax: lvMax > 0 ? String(lvMax) : '',
        notaMin: num(q.notaMin) > 0 ? String(q.notaMin) : '',
        potenciaMin: num(q.potenciaMin) > 0 ? String(Math.min(5, Math.floor(num(q.potenciaMin)))) : '',
        precoMin: '',
        precoMax: priceMax > 0 ? String(priceMax) : '',
        pagina: Math.max(0, Math.floor(num(q.pagina, 0))),
        especieId: Math.max(0, Math.floor(num(q.especieId, 0))),
    };
}

/**
 * Confere uma compra antes de mandar: preço, quantidade e saldo acima da reserva de gold.
 * @returns {{ ok: boolean, error?: string, frame?: object }}
 */
export function buildPurchase({ id, qtd = 1, preco, moeda = 'gold' } = {}, { gold = 0, orbs = 0, reserve = 0 } = {}) {
    if (id == null || id === '') return { ok: false, error: 'Anúncio inválido.' };
    const qty = Math.max(1, Math.floor(num(qtd, 1)));
    const price = Math.floor(num(preco));
    if (!(price > 0)) return { ok: false, error: 'Preço inválido.' };
    const currency = cur(moeda);
    const total = qty * price;
    if (currency === 'gold') {
        const free = Math.max(0, num(gold) - Math.max(0, num(reserve)));
        if (total > free) return { ok: false, error: `Precisa de ${total.toLocaleString('pt-BR')} gold e você pode gastar ${free.toLocaleString('pt-BR')} (a reserva fica guardada).` };
    } else if (total > num(orbs)) {
        return { ok: false, error: `Precisa de ${total.toLocaleString('pt-BR')} gemas e você tem ${num(orbs).toLocaleString('pt-BR')}.` };
    }
    return { ok: true, frame: { t: 'market.comprar', id, qtd: qty, preco: price, moeda: currency, sorteioUi: 1 } };
}

const isMine = (r, me) => Boolean(r) && (
    (me?.id != null && r.vendedorId != null && Number(r.vendedorId) === Number(me.id))
    || (me?.nick && r.vendedor && String(r.vendedor).toLowerCase() === String(me.nick).toLowerCase()));

/**
 * Atualiza os seus anúncios vistos nas listas do mercado (anúncios de um item ou vitrine de Pokémon).
 * A lista de um item é completa: anúncio seu daquele item que sumiu dela foi vendido ou cancelado.
 * @param {Map<string, object>} seen Mapa id -> anúncio (alterado aqui).
 * @param {object} m Resposta do jogo (t 'market', aba 'item' ou 'vitrine').
 * @param {{ id?: number, nick?: string }} me
 */
export function trackOwnRows(seen, m, me, nowMs = Date.now()) {
    if (!m || !Array.isArray(m.linhas)) return 0;
    let found = 0;
    if (m.aba === 'item' && m.itemId != null) {
        const itemId = Number(m.itemId);
        const moeda = cur(m.moeda);
        const ids = new Set();
        for (const r of m.linhas) {
            if (!isMine(r, me) || r.id == null) continue;
            ids.add(String(r.id));
            seen.set(String(r.id), { ...r, tipo: 'item', itemId, moeda, seenAt: nowMs });
            found++;
        }
        for (const [id, r] of seen) if (r.tipo === 'item' && r.itemId === itemId && r.moeda === moeda && !ids.has(id)) seen.delete(id);
    } else if (m.aba === 'vitrine') {
        for (const r of m.linhas) {
            if (!isMine(r, me) || r.id == null) continue;
            seen.set(String(r.id), { ...r, tipo: 'pokemon', moeda: cur(r.moeda ?? m.moeda), seenAt: nowMs });
            found++;
        }
    }
    return found;
}

/** Consultas que acham os seus anúncios pelo que você anunciou (lista de um item ou vitrine filtrada). */
export function ownListingProbes(watch, { nowMs = Date.now(), maxAgeMs = 8 * 86_400_000, limit = 8 } = {}) {
    const out = [];
    const list = [...(watch instanceof Map ? watch.values() : [])].filter((w) => w && nowMs - num(w.at) < maxAgeMs).sort((a, b) => num(b.at) - num(a.at));
    for (const w of list) {
        if (out.length >= limit) break;
        if (w.kind === 'item' && w.itemId != null) out.push({ t: 'market.item', itemId: Number(w.itemId), moeda: cur(w.moeda) });
        else if (w.kind === 'pokemon' && w.speciesId) out.push(buildVitrineQuery({ especieId: w.speciesId, moeda: w.moeda, ordem: 'recentes', nivelMin: 1 }));
    }
    return out;
}

/** Chave e dados de um anúncio criado (market.criar), para procurar depois. */
export function watchFromCreate(frame, state) {
    if (!frame || frame.t !== 'market.criar') return null;
    const moeda = cur(frame.moeda);
    if (frame.tipo === 'pokemon') {
        const pk = (state?.pokemons || []).find((p) => String(p.id) === String(frame.pokemonId));
        const sp = num(pk?.speciesId ?? pk?.pokeId, 0);
        return sp ? { key: `pk:${sp}:${moeda}`, kind: 'pokemon', speciesId: sp, moeda } : null;
    }
    const itemId = num(frame.itemId, 0);
    return itemId ? { key: `item:${itemId}:${moeda}`, kind: 'item', itemId, moeda } : null;
}

/** Resumo do formato de uma resposta do mercado (para diagnóstico no app, sem dados pessoais). */
export function frameShape(m, nowMs = Date.now()) {
    const rows = ['linhas', 'anuncios', 'lista', 'itens', 'meus', 'meusAnuncios'].map((k) => (Array.isArray(m?.[k]) ? [k, m[k]] : null)).find(Boolean);
    return {
        at: nowMs,
        t: String(m?.t || ''),
        aba: m?.aba != null ? String(m.aba) : null,
        keys: Object.keys(m || {}).slice(0, 12),
        rows: rows ? `${rows[0]}[${rows[1].length}]` : null,
        rowKeys: rows && rows[1][0] && typeof rows[1][0] === 'object' ? Object.keys(rows[1][0]).slice(0, 14) : [],
    };
}
