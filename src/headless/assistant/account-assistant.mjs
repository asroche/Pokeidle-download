// Assistente de UMA conta: junta conselhos, rotina diária, controle manual e guia de início.
//
// O controlador da conta (gui-server) cria um destes e passa funções de leitura e de ação. Nada aqui fala
// direto com o jogo: todo comando passa pelo `sendFrame` do controlador, que já respeita o ritmo máximo
// (safety.mjs) e a trava manual.

import { analyzeNativeHunts, rawHitsToKill, wildHuntHp } from '../native-hunt-analyser.mjs';
import { BUYABLE_POTION_IDS, DEFAULT_BALL_PRICES, DEFAULT_ITEM_PRICES, ITEM_IDS, computePassStatus, computeIncubatorStatus, resolvePokemonSpriteDex } from '../protocol-engine.mjs';
import { buildHuntChoices } from './hunt-choices.mjs';
import { buildRecommendations, pickBestHunt, planPurchases, MAX_SHOP_QTY } from './advisor.mjs';
import { buildDailySteps, createDailyRoutine } from './daily-routine.mjs';
import { buildAdvisorInput, preyPending } from './input.mjs';
import { createManualHold } from './manual-hold.mjs';
import { buildOnboardingPlan, isNewAccount } from './onboarding.mjs';
import { buildAccountVision, buildLiveScene, createChatFeed } from './vision.mjs';
import { findStoneBlockedEvolutions, planStoneNeeds } from './stone-finder.mjs';
import { buildDecisions } from './decisions.mjs';

const SNAPSHOT_TTL_MS = 3_000;
const RANKING_TTL_MS = 60_000;
const BUYABLE = new Set([...BUYABLE_POTION_IDS, ITEM_IDS.REVIVE]);
const STARTER_LINES = {
    bulbasaur: ['bulbasaur', 'ivysaur', 'venusaur'],
    charmander: ['charmander', 'charmeleon', 'charizard'],
    squirtle: ['squirtle', 'wartortle', 'blastoise'],
};

/** Descobre a linha do inicial pelo nome da espécie (o id da espécie no servidor pode não ser o da Pokédex). */
export function starterKeyOf(name) {
    const n = String(name || '').toLowerCase();
    return Object.keys(STARTER_LINES).find((k) => STARTER_LINES[k].some((s) => n.includes(s))) || null;
}

/** Valida e precifica linhas de compra. Recusa o que não é bola/cura comprável ou passa da reserva. */
export function validatePurchase(lines, { gold = 0, reserve = 0, catalog = {} } = {}) {
    const out = [];
    let total = 0;
    for (const raw of Array.isArray(lines) ? lines : []) {
        const kind = raw?.kind === 'ball' ? 'ball' : raw?.kind === 'item' ? 'item' : null;
        const id = Number(raw?.id);
        const qty = Math.floor(Number(raw?.qty));
        if (!kind || !Number.isInteger(id) || !(qty >= 1)) continue;
        if (kind === 'ball' && !(id >= 1 && id <= 4)) continue;
        if (kind === 'item' && !BUYABLE.has(id)) continue;
        const price = Number(kind === 'ball'
            ? catalog?.ballPrices?.[id] ?? DEFAULT_BALL_PRICES[id]
            : catalog?.itemPrices?.[id] ?? DEFAULT_ITEM_PRICES[id]);
        if (!(price > 0)) continue;
        const q = Math.min(qty, MAX_SHOP_QTY);
        out.push({ kind, id, qty: q, price, cost: q * price });
        total += q * price;
    }
    const budget = Math.max(0, Number(gold) - Math.max(0, Number(reserve) || 0));
    return { lines: out, total, budget, ok: out.length > 0 && total <= budget };
}

export function createAccountAssistant(deps = {}) {
    const now = deps.now || Date.now;
    const log = deps.log || (() => {});
    const cfg = () => deps.getConfig?.() || {};
    const manual = createManualHold({ now, idleMs: Number(cfg().assistantManualIdleMin || 3) * 60_000 });
    let cache = null;
    let rankingCache = null;
    let lastRoutine = null;
    const chatFeed = createChatFeed({ now });

    const routine = createDailyRoutine({
        ...(deps.routineTiming || {}),
        now,
        sleep: deps.sleep,
        onChange: (snap) => {
            lastRoutine = snap;
            cache = null;
        },
    });

    const online = () => Boolean(deps.isOnline?.());
    const state = () => deps.getState?.() || null;
    const catalog = () => deps.getCatalog?.() || {};

    const ranking = () => {
        // O ranking do /hunt (extensão ou Hub) é o mais fiel para XP e gold; para drop o que importa são os
        // abates por hora, que só o analisador nativo calcula.
        // Agora o nativo vem primeiro: ele conta o dano real do seu Pokémon e se ajusta pelo que o bot viu.
        // O /hunt de fora (que supõe abate com um golpe) fica só de reserva.
        const native = nativeRanking();
        if (Array.isArray(native) && native.length) return native;
        const external = deps.getRanking?.();
        return Array.isArray(external) && external.length ? external : native;
    };

    /**
     * Calibração com o que o bot viu de verdade:
     * - HP dos selvagens no campo comparado com o HP estimado (hpFactor);
     * - tempo real entre abates na hunt atual (corrige o dano: hpFactor de novo);
     * - XP real por abate comparado com o estimado (xpFactor).
     */
    const computeCalibration = ({ st, active, hunts, welcome, speciesById, analyze }) => {
        const calib = { hpFactor: 1, xpFactor: 1, source: [], obs: null };
        const byId = speciesById instanceof Map ? speciesById : null;
        const median = (arr) => {
            const a = [...arr].sort((x, y) => x - y);
            return a.length ? a[Math.floor(a.length / 2)] : null;
        };
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        const ratios = [];
        for (const m of deps.getFieldMobs?.() || []) {
            const esp = byId?.get(Number(m.speciesId));
            const mhp = Number(m.maxHp);
            const lv = Number(m.level);
            if (!esp || !(mhp > 0) || !(lv > 0)) continue;
            ratios.push(mhp / wildHuntHp(esp, lv));
        }
        const hpMed = median(ratios);
        if (hpMed != null && Number.isFinite(hpMed)) {
            calib.hpFactor = clamp(hpMed, 0.1, 10);
            calib.source.push('hp');
        }
        const obs = deps.getHuntObservation?.() || null;
        if (obs && obs.slug && obs.slug === st.huntSlug && String(obs.activeId) === String(active.id)) {
            calib.obs = obs;
            const cur = () => analyze(calib).find((h) => h.slug === obs.slug);
            const base = cur();
            if (base && obs.deltaCount >= 15 && base.golpesPorAbate) {
                const observedMs = obs.activeMs / obs.deltaCount;
                const modelMs = 3_600_000 / Math.max(1, base.killsH);
                // Diferença de tempo vem do dano (mais ou menos golpes por abate): ajusta o HP efetivo.
                calib.hpFactor = clamp(calib.hpFactor * clamp(observedMs / modelMs, 0.25, 4) ** 1.2, 0.1, 10);
                calib.source.push('abates');
            }
            const after = cur();
            if (after && obs.kills >= 10 && obs.xp > 0 && after.killsH > 0) {
                const modelXpKill = after.xpPokemonH / after.killsH;
                if (modelXpKill > 0) {
                    calib.xpFactor = clamp((obs.xp / obs.kills) / modelXpKill, 0.2, 5);
                    calib.source.push('xp');
                }
            }
        }
        void hunts;
        void welcome;
        return calib;
    };

    /** Ranking do analisador nativo (sempre traz abates/h, segurança e chance de pedra por tipo). */
    const nativeRanking = () => {
        const st = state();
        const welcome = deps.getWelcome?.();
        const active = st?.pokemons?.find((p) => p && String(p.id) === String(st.activeId));
        if (!st || !active || !Array.isArray(catalog().huntsList) || !catalog().huntsList.length) return null;
        const obs = deps.getHuntObservation?.() || null;
        const mobsKey = (deps.getFieldMobs?.() || []).filter((m) => Number(m.maxHp) > 0).length > 0 ? 'm' : '';
        const key = `${active.id}|${active.level}|${st.level}|${st.diaSazonal?.tipo || ''}|${catalog().huntsList.length}|${obs?.slug || ''}|${Math.floor((obs?.kills || 0) / 10)}|${mobsKey}`;
        const t = now();
        if (rankingCache && rankingCache.key === key && t - rankingCache.at < RANKING_TTL_MS) return rankingCache.list;
        void obs;
        const lv = Number(st.level || 0);
        const unlocked = Array.isArray(st.huntsLiberadas) ? new Set(st.huntsLiberadas.map(String)) : null;
        const hunts = catalog().huntsList.filter((h) => (!lv || h.nivel <= lv) && (!h.requer || !unlocked || unlocked.has(String(h.slug))));
        let list = null;
        let calib = null;
        try {
            const speciesById = deps.getSpeciesById?.() || null;
            const analyze = (calibration) => analyzeNativeHunts({
                hunts,
                activePokemon: active,
                trainer: st,
                speciesById,
                typeChart: welcome?.tabelaTipos || null,
                diaSazonal: st.diaSazonal || null,
                nowMs: t,
                calibration,
            }).ranked;
            calib = computeCalibration({ st, active, hunts, welcome, speciesById, analyze });
            list = analyze(calib).map((h) => ({ ...h, area: catalog().huntsBySlug?.[h.slug]?.area || '' }));
        } catch {
            list = null;
        }
        rankingCache = { key, at: t, list, calib };
        return list;
    };

    const input = () => {
        const s = deps.getStats?.() || {};
        return buildAdvisorInput({
            state: state(),
            catalog: catalog(),
            config: cfg(),
            stats: s.stats || {},
            uptimeMs: s.uptimeMs || 0,
            online: online(),
            ranking: ranking(),
            vote: deps.getVote?.() || null,
            seasonalType: deps.getSeasonalType?.() || null,
            speciesById: deps.getSpeciesById?.() || null,
            evolutionsReady: (deps.getEvolutionsReady?.() || []).filter((e) => e?.ready).map((e) => ({ id: e.pokemonId, name: e.fromName, to: e.toName, alvoId: e.alvoId })),
            manual: manual.snapshot(),
            nowMs: now(),
        });
    };
    const stoneNeeds = () => {
        const st = state();
        const byId = deps.getSpeciesById?.();
        if (!st || !(byId instanceof Map)) return [];
        const team = (st.pokemons || []).filter((p) => p && p.slot != null);
        const blocked = findStoneBlockedEvolutions({ pokemons: team, byId, items: st.items || {}, pedras: deps.getWelcome?.()?.pedrasEvolucao || null });
        if (!blocked.length) return [];
        return planStoneNeeds({ blocked, hunts: nativeRanking() || [], trainerLevel: Number(st.level || 0), stonePrice: (id) => deps.getStonePrice?.(id) ?? null });
    };
    const inputWithChat = () => ({ ...input(), chatEvents: chatFeed.snapshot().events, stoneNeeds: stoneNeeds() });

    const buy = (lines) => {
        const st = state();
        const v = validatePurchase(lines, { gold: st?.gold, reserve: cfg().minGoldReserve, catalog: catalog() });
        if (!v.ok) {
            log('warn', v.lines.length ? 'Compra cancelada: passaria da reserva de gold.' : 'Compra cancelada: nada válido para comprar.');
            return 0;
        }
        let sent = 0;
        for (const l of v.lines) {
            if (deps.sendFrame?.({ t: 'shop.buy', kind: l.kind, id: l.id, qty: l.qty })) sent += 1;
        }
        if (sent) log('shop', `Assistente: compra enviada (${v.lines.map((l) => `${l.qty}x #${l.id}`).join(', ')}).`);
        return sent;
    };

    const routineApi = () => ({
        isOnline: online,
        reconnect: () => deps.reconnect?.(),
        passStatus: () => {
            const st = state();
            if (!st?.passe) return { canClaim: false, locked: Number(st?.level || 0) < 10 };
            const p = computePassStatus(st.passe, Number(st.level || 0), now());
            return { ...p, locked: Number(st.level || 0) < 10 };
        },
        claimPass: () => deps.triggerAction?.('pass'),
        claimsAvailable: () => {
            const d = input().daily;
            return d.affiliatePending || d.sacrificePts >= 50;
        },
        claimAll: () => deps.triggerAction?.('claim-all'),
        preyPending: () => {
            const st = state();
            return Boolean(st && cfg().preyEnabled !== false && preyPending(st, now()));
        },
        rollPrey: () => deps.triggerAction?.('prey'),
        incubatorStatus: () => (state() ? computeIncubatorStatus(state(), now()) : null),
        runIncubator: () => deps.triggerAction?.('incubator-run'),
        purchaseLines: () => planPurchases(input()).lines.filter((l) => l.qty > 0),
        buy,
        bestHunt: () => {
            const inp = input();
            const best = pickBestHunt(inp.ranking, { trainerLevel: inp.trainerLevel, objective: inp.objective });
            if (!best) return null;
            return { slug: best.slug, name: best.name, current: inp.hunt?.slug === best.slug };
        },
        setHunt: (slug) => deps.setHunt?.(slug),
        currentHunt: () => state()?.huntSlug || null,
        huntName: (slug) => catalog().huntNames?.[slug] || slug,
        voteStatus: () => {
            const v = deps.getVote?.();
            if (!v) return null;
            return { available: Boolean(v.available), detail: v.available ? '' : (v.remainingMs > 0 ? `Próximo voto em ${Math.ceil(v.remainingMs / 60_000)} min.` : 'Voto do dia já feito.') };
        },
        openVote: () => deps.openVote?.(),
    });

    const startDaily = (opts = {}) => {
        if (routine.isRunning()) return false;
        const c = cfg();
        const enabled = opts?.steps && typeof opts.steps === 'object' ? opts.steps : null;
        const huntTarget = typeof opts?.hunt === 'string' && opts.hunt ? opts.hunt : undefined;
        log('info', 'Rotina diária iniciada.');
        void routine.start(
            buildDailySteps(routineApi(), {
                routineBuy: enabled ? enabled.compras !== false : c.assistantRoutineBuy !== false,
                routineHunt: c.assistantRoutineHunt === true,
                enabled,
                huntTarget,
            }),
            { isHeld: () => manual.isActive() },
        ).then((snap) => log('reward', snap.result || 'Rotina diária terminou.'));
        return true;
    };

    /** Onde a conta caça, se a hunt está travada por você e as hunts liberadas para escolher. */
    const huntControl = () => {
        const st = state();
        const c = cfg();
        const cat = catalog();
        const lv = Number(st?.level || 0);
        const unlocked = Array.isArray(st?.huntsLiberadas) ? new Set(st.huntsLiberadas.map(String)) : null;
        const options = (Array.isArray(cat.huntsList) ? cat.huntsList : [])
            .filter((h) => h && h.slug && (!lv || Number(h.nivel || 0) <= lv) && (!h.requer || !unlocked || unlocked.has(String(h.slug))))
            .map((h) => ({ slug: String(h.slug), name: String(h.nome || h.slug), level: Number(h.nivel || 0), area: String(h.area || '') }))
            .sort((a, b) => (a.area === 'outland') - (b.area === 'outland') || a.level - b.level || a.name.localeCompare(b.name));
        const nameOf = (slug) => (slug ? cat.huntNames?.[slug] || slug : null);
        return {
            current: st?.huntSlug || null,
            currentName: nameOf(st?.huntSlug),
            lock: c.huntLockSlug || null,
            lockName: nameOf(c.huntLockSlug),
            auto: !c.huntLockSlug && c.huntGuideMode === 'auto',
            options,
        };
    };

    /** Cena ao vivo: barata, então sai fresca em todo retrato (o resto fica 3 s em cache). */
    const liveScene = (inp) => {
        try {
            return buildLiveScene({
                state: state(), input: inp || {}, catalog: catalog(), mobs: deps.getFieldMobs?.() || [], kills: deps.getKills?.() || 0,
                dexOf: (id, name) => resolvePokemonSpriteDex(id, name, catalog().pokemonDexByName || null),
            });
        } catch {
            return null;
        }
    };

    const getSnapshot = ({ force = false } = {}) => {
        const t = now();
        const withLive = (value, inp) => {
            const move = deps.getHuntMove?.() || null;
            return { ...value, hunt: value.hunt ? { ...value.hunt, move } : value.hunt, scene: liveScene(inp) };
        };
        if (!force && cache && t - cache.at < SNAPSHOT_TTL_MS) return withLive(cache.value, cache.input);
        let advice;
        let onboarding = null;
        let vision = null;
        let decisions = null;
        let lastInput = null;
        let stones = [];
        try {
            const inp = inputWithChat();
            lastInput = inp;
            stones = inp.stoneNeeds;
            try { decisions = buildDecisions(inp, cfg(), state()); } catch { decisions = null; }
            vision = buildAccountVision({ state: state(), input: inp, catalog: catalog(), chat: chatFeed.snapshot() });

            advice = buildRecommendations(inp);
            const st = state();
            if (st && isNewAccount({ trainerLevel: st.level, pokemons: st.pokemons })) {
                const starter = (st.pokemons || []).find((p) => p?.starter);
                onboarding = buildOnboardingPlan({
                    trainerLevel: st.level,
                    gold: st.gold,
                    potions: inp.stock.items?.[ITEM_IDS.SMALL_POTION],
                    balls: inp.stock.balls?.[1],
                    seasonalType: inp.seasonal.type,
                    starterKey: starter ? starterKeyOf(starter.nome || starter.name || catalog().pokemonNames?.[starter.speciesId]) : null,
                    voteAvailable: inp.daily.voteAvailable,
                    passClaimable: inp.daily.passClaimable,
                });
            }
        } catch (err) {
            advice = { generatedAt: t, summary: 'Assistente sem dados ainda.', counts: { now: 0, total: 0 }, items: [], error: err?.message || String(err) };
        }
        const value = { advice, onboarding, vision, decisions, stones, hunt: (() => { try { return huntControl(); } catch { return null; } })(), routine: lastRoutine || routine.snapshot(), manual: manual.snapshot() };
        cache = { at: t, value, input: lastInput };
        return withLive(value, lastInput);
    };

    /**
     * Quantos golpes cada Pokémon precisa, em média, para derrubar os selvagens da hunt atual (menos = sobe mais rápido).
     * @returns {{ hunt: string|null, byId: Record<string, number> }}
     */
    const teamFit = () => {
        const st = state();
        const hunt = st?.huntSlug ? catalog().huntsBySlug?.[st.huntSlug] : null;
        const byIdSp = deps.getSpeciesById?.() || null;
        const out = { hunt: hunt ? String(hunt.nome || hunt.slug) : null, byId: {} };
        if (!hunt || !(byIdSp instanceof Map)) return out;
        const level = Math.max(1, Number(hunt.nivel || 1));
        const especies = (hunt.especies || []).map((e) => ({ esp: byIdSp.get(Number(e.pokeId)), pontos: Number(e.pontos) || 0 })).filter((e) => e.esp && e.pontos > 0);
        if (!especies.length) return out;
        const typeChart = deps.getWelcome?.()?.tabelaTipos || null;
        const tipoDia = st.diaSazonal?.tipo || null;
        const hpFactor = rankingCache?.calib?.hpFactor || 1;
        for (const pk of st.pokemons || []) {
            if (!pk?.stats || pk.id == null) continue;
            const sp = byIdSp.get(Number(pk.speciesId));
            if (!sp) continue;
            const pkTipos = [sp.type1, sp.type2].filter(Boolean).map((t) => String(t).toUpperCase());
            let sum = 0;
            let w = 0;
            for (const e of especies) {
                const raw = rawHitsToKill({ activePokemon: pk, activeSpecies: sp, pkTipos, wildEsp: e.esp, wildLevel: e.esp.huntLevel ?? level, typeChart, tipoDia }, hpFactor);
                if (raw == null) continue;
                sum += e.pontos * Math.max(1, Math.ceil(raw - 1e-9));
                w += e.pontos;
            }
            if (w > 0) out.byId[String(pk.id)] = Math.round((sum / w) * 10) / 10;
        }
        return out;
    };

    /** Hunts para um estilo (XP, gold, shiny, pedra de um tipo), melhor primeiro. */
    const huntChoices = ({ style = 'xp', stoneType = null } = {}) => {
        const st = state();
        const ranking = nativeRanking() || [];
        const res = buildHuntChoices({
            ranking,
            style,
            stoneType,
            trainerLevel: Number(st?.level || 0),
            pedras: deps.getWelcome?.()?.pedrasEvolucao || null,
            currentSlug: st?.huntSlug || null,
            calibration: rankingCache?.calib || null,
        });
        const active = st?.pokemons?.find((p) => p && String(p.id) === String(st.activeId));
        return { ...res, activePokemon: active ? { name: active.nome || active.name || null, level: Number(active.level || 0) } : null, lock: cfg().huntLockSlug || null };
    };

    return {
        /** Lê frames do chat do jogo (só leitura). Devolve true quando o frame era do chat. */
        ingestFrame: (m) => {
            const was = chatFeed.ingest(m);
            if (was && String(m?.t || '') !== 'chat') cache = null;
            return was;
        },
        /** Decide se um comando ao jogo pode sair (trava manual). */
        allowsFrame: (frame) => manual.allows(frame),
        asUser: (fn) => manual.asUser(fn),
        isManual: () => manual.isActive(),
        takeManual: (minutes = 0) => {
            const snap = manual.take({ minutes });
            cache = null;
            log('info', minutes > 0 ? `Você assumiu a conta por ${minutes} min: o bot não manda comandos.` : 'Você assumiu a conta: o bot não manda comandos até você devolver.');
            return snap;
        },
        releaseManual: () => {
            const snap = manual.release();
            cache = null;
            log('info', 'Conta devolvida ao bot.');
            return snap;
        },
        noteUserInput: () => {
            const wasActive = manual.isActive();
            const snap = manual.noteUserInput({ auto: cfg().assistantAutoManual !== false });
            if (!wasActive && snap.active) {
                cache = null;
                log('info', 'Você mexeu no jogo desta conta: o bot pausou os comandos até você ficar parado.');
            }
            return snap;
        },
        lastUserInputAt: () => manual.snapshot().lastInputAt || 0,
        teamFit,
        huntChoices,
        applyConfig: () => manual.setIdleMs(Number(cfg().assistantManualIdleMin || 3) * 60_000),
        startDaily,
        stopDaily: () => { routine.stop(); cache = null; return true; },
        buy,
        getSnapshot,
    };
}
