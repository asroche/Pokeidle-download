// Ícones dos itens do próprio jogo para o app do celular.
// O PC baixa a lista pública de itens (/assets/items.json) e a imagem de cada item uma vez,
// guarda numa pasta e serve para o celular. Sem internet ou sem achar, o app usa outro ícone.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GAME_ORIGIN = 'https://pokeidle.io';
const ITEMS_TTL_MS = 3 * 86_400_000;
const MISS_TTL_MS = 30 * 60_000;
const DIRS_TTL_MS = 3 * 86_400_000;
// O items.json traz só o nome do arquivo para a maioria dos itens; estas são as pastas onde ele costuma estar.
const ICON_DIRS = Object.freeze(['/assets/items/', '/assets/itens/', '/assets/icons/', '/assets/img/items/', '/assets/', '/assets/stones/', '/img/items/', '/items/']);
const EXT_TYPES = Object.freeze({ png: 'image/png', gif: 'image/gif', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' });

export const normalizeItemName = (name) => String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** URLs possíveis do ícone, na ordem de tentativa (a pasta que já deu certo vem primeiro). */
export function iconCandidates(icon, preferredDir = null, { found = [], category = '' } = {}) {
    const raw = String(icon || '').trim();
    if (!raw) return [];
    if (/^https?:\/\//i.test(raw)) return [raw];
    const file = raw.replace(/^\.?\/*/, '');
    const cat = String(category || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '');
    const byCat = cat ? [`/assets/${cat}/`, `/assets/${cat}s/`, `/assets/items/${cat}/`, `/assets/itens/${cat}/`] : [];
    // Com a pasta dos ícones já descoberta, tenta poucas (para não pesar no servidor do jogo).
    const dirs = preferredDir
        ? [...new Set([preferredDir, ...byCat, ...found.slice(0, 3)].filter(Boolean))]
        : [...new Set([...found, ...ICON_DIRS, ...byCat].filter(Boolean))];
    const urls = dirs.map((d) => `${GAME_ORIGIN}${d}${file}`);
    // Caminho absoluto: primeiro ele mesmo; se falhar, o nome do arquivo nas outras pastas.
    if (raw.startsWith('/')) return [...new Set([`${GAME_ORIGIN}${raw}`, ...dirs.map((d) => `${GAME_ORIGIN}${d}${raw.split('/').pop()}`)])];
    return urls;
}

/** Pastas de imagem citadas no HTML e nos scripts do jogo (as de item e ícone primeiro). */
export function assetDirsFromSource(text) {
    const count = new Map();
    const re = /["'`(]((?:\/|\.\/)?(?:assets|img|images|static|sprites|icons)\/[A-Za-z0-9_\-/]*\/)/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
        let d = m[1].replace(/^\.\//, '/');
        if (!d.startsWith('/')) d = `/${d}`;
        if (d.length > 60 || /\/\//.test(d)) continue;
        count.set(d, (count.get(d) || 0) + 1);
    }
    const score = (d) => (/item|iten|icon|icone|bag|mochila|stone|pedra/i.test(d) ? 1000 : 0) + count.get(d);
    return [...count.keys()].sort((a, b) => score(b) - score(a)).slice(0, 24);
}

/** Item pelo nome: igual, sem espaços, ou o único que contém o nome (ex.: "Poké Ball" e "Pokeball"). */
export function findItem(items, key) {
    if (!items || !key) return null;
    if (items[key]) return items[key];
    const flat = key.replace(/ /g, '');
    let hit = null;
    let count = 0;
    for (const [k, v] of Object.entries(items)) {
        const kf = k.replace(/ /g, '');
        if (kf === flat) return v;
        if (flat.length >= 4 && (kf.includes(flat) || flat.includes(kf))) { hit = v; count++; }
    }
    return count === 1 ? hit : null;
}

/**
 * @param {{ dataRoot: string, fetchImpl?: Function, now?: () => number }} opts
 */
export function createGameIcons({ dataRoot, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    const dir = join(dataRoot || '.', '.pokebot-app-icones');
    const indexPath = join(dir, 'indice.json');
    let index = { items: null, itemsAt: 0, files: {}, misses: {}, dir: null };
    try {
        const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
        if (parsed && typeof parsed === 'object') index = { ...index, ...parsed, files: parsed.files || {}, misses: parsed.misses || {} };
    } catch { /* primeira vez */ }
    const save = () => {
        try {
            mkdirSync(dir, { recursive: true });
            writeFileSync(indexPath, JSON.stringify(index), 'utf8');
        } catch { /* opcional */ }
    };

    let itemsLoading = null;
    const loadItems = async () => {
        if (index.items && now() - index.itemsAt < ITEMS_TTL_MS) return index.items;
        if (itemsLoading) return itemsLoading;
        itemsLoading = (async () => {
            try {
                const r = await fetchImpl(`${GAME_ORIGIN}/assets/items.json`, { signal: AbortSignal.timeout(12_000) });
                if (r?.ok) {
                    const j = await r.json();
                    const out = {};
                    for (const it of (Array.isArray(j) ? j : j?.items) || []) {
                        if (!it || !it.name || !it.icon) continue;
                        out[normalizeItemName(it.name)] = { id: it.id, icon: String(it.icon), category: it.category ? String(it.category) : '' };
                    }
                    if (Object.keys(out).length) {
                        index.items = out;
                        index.itemsAt = now();
                        index.misses = {};
                        save();
                    }
                }
            } catch { /* sem internet: fica com a lista antiga */ }
            return index.items;
        })();
        try { return await itemsLoading; } finally { itemsLoading = null; }
    };

    let dirsLoading = null;
    const loadDirs = async () => {
        if (Array.isArray(index.dirs) && now() - (index.dirsAt || 0) < DIRS_TTL_MS) return index.dirs;
        if (dirsLoading) return dirsLoading;
        dirsLoading = (async () => {
            try {
                const r = await fetchImpl(`${GAME_ORIGIN}/`, { signal: AbortSignal.timeout(12_000) });
                const html = r?.ok ? await r.text() : '';
                let text = html;
                const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi), ...html.matchAll(/<link[^>]+href=["']([^"']+\.js)["']/gi)]
                    .map((x) => x[1]).filter((u) => u.startsWith('/') || u.startsWith('./') || u.startsWith(GAME_ORIGIN)).slice(0, 8);
                for (const src of scripts) {
                    try {
                        const url = src.startsWith('http') ? src : `${GAME_ORIGIN}/${src.replace(/^\.?\//, '')}`;
                        const js = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
                        if (js?.ok) text += `\n${(await js.text()).slice(0, 6_000_000)}`;
                    } catch { /* segue */ }
                }
                const dirs = assetDirsFromSource(text);
                if (html) {
                    index.dirs = dirs;
                    index.dirsAt = now();
                    if (dirs.length) index.misses = {};
                    save();
                }
            } catch { /* sem internet */ }
            return index.dirs || [];
        })();
        try { return await dirsLoading; } finally { dirsLoading = null; }
    };

    const inflight = new Map();
    // No máximo 6 ícones baixando do site do jogo ao mesmo tempo (depois ficam guardados no PC).
    let running = 0;
    const waiters = [];
    const slot = async () => {
        if (running >= 6) await new Promise((r) => waiters.push(r));
        running++;
    };
    const release = () => { running--; waiters.shift()?.(); };
    const fetchIcon = async (key, icon, category = '') => {
        await slot();
        try { return await fetchIconNow(key, icon, category); } finally { release(); }
    };
    const fetchIconNow = async (key, icon, category = '') => {
        const found = await loadDirs();
        for (const url of iconCandidates(icon, index.dir, { found, category })) {
            try {
                const r = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
                const type = String(r?.headers?.get?.('content-type') || '');
                if (!r?.ok || !type.startsWith('image/')) continue;
                const buf = Buffer.from(await r.arrayBuffer());
                if (!buf.length) continue;
                const ext = (type.split('/')[1] || 'png').split(/[;+]/)[0].replace('jpeg', 'jpg');
                const file = `${key.replace(/[^a-z0-9]+/g, '-')}.${ext}`;
                mkdirSync(dir, { recursive: true });
                writeFileSync(join(dir, file), buf);
                index.files[key] = file;
                delete index.misses[key];
                if (!/^https?:/.test(icon)) {
                    const m = url.slice(GAME_ORIGIN.length).match(/^(.*\/)[^/]+$/);
                    if (m) index.dir = m[1];
                }
                save();
                return file;
            } catch { /* tenta a próxima */ }
        }
        index.misses[key] = now();
        save();
        return null;
    };

    /**
     * Ícone de um item pelo nome (como aparece na mochila).
     * @returns {Promise<{ type: string, body: Buffer } | null>}
     */
    const getIcon = async (name) => {
        const key = normalizeItemName(name);
        if (!key) return null;
        const cached = index.files[key];
        if (cached && existsSync(join(dir, cached))) {
            const ext = cached.split('.').pop();
            return { type: EXT_TYPES[ext] || 'image/png', body: readFileSync(join(dir, cached)) };
        }
        if (index.misses[key] && now() - index.misses[key] < MISS_TTL_MS) return null;
        if (!inflight.has(key)) {
            inflight.set(key, (async () => {
                const items = await loadItems();
                const entry = findItem(items, key);
                if (!entry) {
                    if (items) { index.misses[key] = now(); save(); }
                    return null;
                }
                return fetchIcon(key, entry.icon, entry.category);
            })().finally(() => inflight.delete(key)));
        }
        const file = await inflight.get(key);
        if (!file) return null;
        const ext = file.split('.').pop();
        try {
            return { type: EXT_TYPES[ext] || 'image/png', body: readFileSync(join(dir, file)) };
        } catch {
            return null;
        }
    };

    return { getIcon, loadItems, loadDirs };
}
