// Assistente: olha o estado de UMA conta e diz o que vale fazer agora.
//
// Funções puras: recebem um retrato da conta (montado por `buildAdvisorInput`) e devolvem recomendações.
// Cada conta tem o próprio retrato, então as 4 contas recebem conselhos diferentes, de acordo com o time,
// o nível, o gold e o que cada uma já fez no dia.
//
// Uma recomendação tem:
//   { id, cat, prio, title, detail, action? }
//   cat: 'diario' | 'hunt' | 'time' | 'xp' | 'compras' | 'alerta'
//   prio: 1 (faça agora) | 2 (vale a pena) | 3 (informativo)
//   action: { name, payload, label } que o Hub executa quando você clica (sempre opcional).

import { adviseStones } from './stone-finder.mjs';
import {
    BALLS, DEATHS_PER_HOUR_LIMIT, FIRST_STAGE_CATCH_PCT, HUNT_SWAP_MIN_GAIN, MAX_LEVEL_ABOVE_TRAINER,
    TEAM_SIZE, nextUnlock,
} from './knowledge.mjs';

export const MIN_HOURS_FOR_RATES = 0.25;
export const DEFAULT_HORIZON_HOURS = 8;
export const MAX_SHOP_QTY = 9999;
const SAFETY_MARGIN = 1.15;

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const fmt = (n) => Math.round(num(n)).toLocaleString('pt-BR');
const upper = (s) => String(s || '').toUpperCase();

const OBJECTIVE_KEY = { xp: 'xpPokemonH', ouro: 'ouroH', drop: 'killsH' };
const OBJECTIVE_LABEL = { xp: 'XP/h', ouro: 'gold/h', drop: 'abates/h' };

// ----------------------------------------------------------------------------------------------------------
// Hunt
// ----------------------------------------------------------------------------------------------------------

/** Escolhe a melhor hunt segura e liberada para o objetivo. */
export function pickBestHunt(ranking, { trainerLevel = 0, objective = 'xp', area = null } = {}) {
    const key = OBJECTIVE_KEY[objective] || OBJECTIVE_KEY.xp;
    const lv = num(trainerLevel);
    const list = (Array.isArray(ranking) ? ranking : [])
        .filter((h) => h && h.slug && !h.unsafe && (lv <= 0 || num(h.level) <= lv))
        .filter((h) => !area || (area === 'outland' ? h.area === 'outland' : h.area !== 'outland'));
    if (!list.length) return null;
    return [...list].sort((a, b) => (num(b[key]) - num(a[key])) || (num(b.xpPokemonH) - num(a.xpPokemonH)))[0];
}

/** "mata em ~3 golpes (~6 s por abate)" quando o ranking sabe o dano do seu Pokémon. */
function killText(h) {
    if (!h || h.golpesPorAbate == null) return '';
    const g = num(h.golpesPorAbate);
    const golpes = g <= 1.05 ? '1 golpe' : `~${g.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} golpes`;
    return ` (mata em ${golpes}, ~${Math.round(num(h.segPorAbate))} s por abate)`;
}

export function adviseHunt(input) {
    const out = [];
    const objective = OBJECTIVE_KEY[input.objective] ? input.objective : 'xp';
    const key = OBJECTIVE_KEY[objective];
    const label = OBJECTIVE_LABEL[objective];
    const ranking = Array.isArray(input.ranking) ? input.ranking : [];
    const hunt = input.hunt || null;
    const stats = input.stats || {};
    const hours = num(stats.hours);
    const deathsH = hours >= MIN_HOURS_FOR_RATES ? num(stats.deaths) / hours : 0;

    // Objetivo drop: a melhor Outland liberada (todas têm selvagem no 150; só muda a chance de drop).
    if (objective === 'drop' && num(input.trainerLevel) >= 150 && hunt?.area !== 'outland') {
        out.push({
            id: 'hunt-outland',
            cat: 'hunt',
            prio: 2,
            title: 'Para drop raro, vá para a Outland mais alta liberada',
            detail: 'Todas as Outlands têm selvagens no nível 150; a mais alta só aumenta a chance de Boss Token e fragmentos. Outland não tem shiny.',
            action: { name: 'outland-tier', payload: {}, label: 'Subir Outland' },
        });
    }

    if (!ranking.length) {
        if (!hunt) {
            out.push({
                id: 'hunt-none', cat: 'hunt', prio: 3,
                title: 'Sem ranking de hunts ainda',
                detail: 'Assim que o jogo mandar a lista de hunts e a ficha do seu Pokémon ativo, o Assistente compara XP/h e gold/h de cada área.',
            });
        }
        return out;
    }

    const current = hunt ? ranking.find((h) => h.slug === hunt.slug) : null;
    // Sem filtro de área: o ranking já compara Outland e Mapa pelo mesmo critério (XP/h, gold/h ou abates/h).
    const best = pickBestHunt(ranking, { trainerLevel: input.trainerLevel, objective });

    if (current?.unsafe || deathsH > DEATHS_PER_HOUR_LIMIT) {
        const safer = pickBestHunt(ranking.filter((h) => num(h.level) < num(current?.level ?? hunt?.level ?? Infinity)), {
            trainerLevel: input.trainerLevel, objective,
        }) || best;
        out.push({
            id: 'hunt-danger',
            cat: 'alerta',
            prio: 1,
            title: current?.unsafe ? `${hunt?.name || 'Esta hunt'} é perigosa para o seu ativo` : `Seu time está caindo (${deathsH.toFixed(1)} desmaios/h)`,
            detail: `Cada vez que o time inteiro cai, você perde 10% do XP do nível. ${safer && safer.slug !== hunt?.slug
                ? `Desça para ${safer.name} (Nv ${fmt(safer.level)}): ${fmt(safer[key])} ${label} sem risco.`
                : 'Desça de nível de hunt ou troque o ativo por um de tipo melhor.'}`,
            action: safer && safer.slug !== hunt?.slug ? { name: 'set-hunt', payload: { slug: safer.slug }, label: `Ir para ${safer.name}` } : undefined,
        });
        return out;
    }

    if (!best) return out;
    if (!hunt || !current) {
        out.push({
            id: 'hunt-best',
            cat: 'hunt',
            prio: 2,
            title: `Melhor hunt para ${label}: ${best.name}`,
            detail: `Nv ${fmt(best.level)}: cerca de ${fmt(best.xpPokemonH)} XP/h e ${fmt(best.ouroH)} gold/h com o seu ativo e bônus atuais${killText(best)}.`,
            action: { name: 'set-hunt', payload: { slug: best.slug }, label: `Ir para ${best.name}` },
        });
        return out;
    }
    const cur = num(current[key]);
    const gain = cur > 0 ? (num(best[key]) - cur) / cur : (num(best[key]) > 0 ? 1 : 0);
    if (best.slug !== current.slug && gain >= HUNT_SWAP_MIN_GAIN) {
        out.push({
            id: 'hunt-swap',
            cat: 'hunt',
            prio: gain >= 0.5 ? 1 : 2,
            title: `Troque para ${best.name}: +${Math.round(gain * 100)}% de ${label}`,
            detail: `Agora: ${current.name} com ~${fmt(cur)} ${label}${killText(current)}. ${best.name} (Nv ${fmt(best.level)}) dá ~${fmt(best[key])} ${label}${killText(best)} sem risco para o seu ativo. A conta já usa o dano do seu Pokémon ativo em cada selvagem.`,
            action: { name: 'set-hunt', payload: { slug: best.slug }, label: `Ir para ${best.name}` },
        });
    } else {
        out.push({
            id: 'hunt-ok',
            cat: 'hunt',
            prio: 3,
            title: `Você já está numa boa hunt (${current.name})`,
            detail: `~${fmt(cur)} ${label}${killText(current)}. Nenhuma hunt liberada rende ${Math.round(HUNT_SWAP_MIN_GAIN * 100)}% a mais com segurança.`,
        });
    }
    return out;
}

// ----------------------------------------------------------------------------------------------------------
// Time
// ----------------------------------------------------------------------------------------------------------

export function adviseTeam(input) {
    const out = [];
    const team = Array.isArray(input.team) ? input.team : [];
    const bench = Array.isArray(input.bench) ? input.bench : [];
    const active = input.active || team.find((p) => p.isActive) || null;
    const seasonalType = upper(input.seasonal?.type);
    const trainerLevel = num(input.trainerLevel);

    // Dia Sazonal: o tipo sorteado fica 2x mais forte na hunt (não vale na Outland).
    const inOutland = input.hunt?.area === 'outland';
    const hasType = (p) => (p?.types || []).map(upper).includes(seasonalType);
    const canFight = (p) => p.isStarter || !trainerLevel || num(p.level) <= trainerLevel + MAX_LEVEL_ABOVE_TRAINER;
    const healthy = (p) => p.hpPct == null || p.hpPct > 25;
    if (seasonalType && active && !inOutland && !hasType(active)) {
        const byLevel = (a, b) => num(b.level) - num(a.level);
        const inTeam = team.filter((p) => p && !p.isActive && hasType(p) && canFight(p) && healthy(p)).sort(byLevel)[0];
        const inBench = bench.filter((p) => p && hasType(p) && canFight(p)).sort(byLevel)[0];
        const minLevel = num(active.level) * 0.6;
        if (inTeam && num(inTeam.level) >= minLevel) {
            out.push({
                id: 'team-seasonal',
                cat: 'time',
                prio: 2,
                title: `Dia Sazonal de ${seasonalType}: use ${inTeam.name} como ativo`,
                detail: `Pokémon do tipo do dia ficam 2x mais fortes nas hunts do Mapa. ${inTeam.name} (Nv ${fmt(inTeam.level)}) ganha o bônus; ${active.name} não. Os selvagens desse tipo também ficam mais fortes (o Escudo do Novato protege quem está abaixo da mediana do servidor).`,
                action: { name: 'team-active', payload: { pokemonId: inTeam.id }, label: `Ativar ${inTeam.name}` },
            });
        } else if (inBench && num(inBench.level) >= minLevel) {
            out.push({
                id: 'team-seasonal',
                cat: 'time',
                prio: 3,
                title: `Dia Sazonal de ${seasonalType}: ${inBench.name} ganharia o bônus`,
                detail: `${inBench.name} (Nv ${fmt(inBench.level)}) é do tipo do dia, mas está fora do time. Coloque no time pelo jogo e depois ative: ele bate 2x mais forte até a virada das 18:00 (Brasília).`,
            });
        }
    } else if (seasonalType && active && !inOutland) {
        out.push({
            id: 'team-seasonal-ok', cat: 'time', prio: 3,
            title: `${active.name} está com o bônus do Dia Sazonal (${seasonalType})`,
            detail: 'Aproveite para farmar hoje: até a virada das 18:00 (Brasília) ele bate 2x mais forte nas hunts do Mapa.',
        });
    }

    if (team.length > 0 && team.length < TEAM_SIZE) {
        const free = TEAM_SIZE - team.length;
        const candidates = bench
            .filter((p) => p && (p.isStarter || num(p.level) <= trainerLevel + MAX_LEVEL_ABOVE_TRAINER))
            .sort((a, b) => num(b.level) - num(a.level))
            .slice(0, free);
        out.push({
            id: 'team-slots',
            cat: 'time',
            prio: 2,
            title: `Seu time tem ${free} vaga${free > 1 ? 's' : ''} livre${free > 1 ? 's' : ''}`,
            detail: candidates.length
                ? `Coloque ${candidates.map((p) => `${p.name} (Nv ${fmt(p.level)})`).join(', ')}: quando o ativo desmaia sem revive, o próximo do time entra no lugar e a hunt não para.`
                : 'Quando o ativo desmaia sem revive, o próximo do time entra no lugar. Capture e guarde alguns Pokémon de tipos diferentes.',
        });
    }

    const evolutions = Array.isArray(input.evolutionsReady) ? input.evolutionsReady : [];
    for (const evo of evolutions.slice(0, 3)) {
        out.push({
            id: `team-evolve-${evo.id}`,
            cat: 'time',
            prio: 2,
            title: `${evo.name} já pode evoluir${evo.to ? ` para ${evo.to}` : ''}`,
            detail: 'Evoluir aumenta os status e, na forma final, a chance de dropar pedra. Evolução não tem volta: confira antes se não quer guardar o Pokémon como está.',
            action: { name: 'evolve-pokemon', payload: { pokemonId: evo.id, alvoId: evo.alvoId }, label: 'Evoluir', confirm: `Evoluir ${evo.name}${evo.to ? ` para ${evo.to}` : ''}? Isso não pode ser desfeito.` },
        });
    }

    if (input.xpShare && num(input.xpShare.free) > 0) {
        out.push({
            id: 'team-xpshare',
            cat: 'xp',
            prio: 2,
            title: `XP Share com ${input.xpShare.free} vaga${input.xpShare.free > 1 ? 's' : ''} livre${input.xpShare.free > 1 ? 's' : ''}`,
            detail: 'A Casa reparte de 25% a 100% do XP da hunt com os Pokémon registrados. Registre o mais atrasado do time para ele subir sem lutar.',
        });
    }
    return out;
}

// ----------------------------------------------------------------------------------------------------------
// XP e progressão
// ----------------------------------------------------------------------------------------------------------

export function adviseXp(input) {
    const out = [];
    const lv = num(input.trainerLevel);
    const unlock = nextUnlock(lv);
    const stats = input.stats || {};
    const hours = num(stats.hours);
    if (unlock) {
        out.push({
            id: 'xp-unlock',
            cat: 'xp',
            prio: 3,
            title: `Próximo desbloqueio no nível ${fmt(unlock.level)}: ${unlock.label}`,
            detail: `Faltam ${fmt(unlock.level - lv)} níveis. Não suba de área só porque abriu: hunt alta com tipo errado rende menos e pode derrubar o time.`,
        });
    }
    if (input.vip === false && lv >= 10) {
        out.push({
            id: 'xp-vip',
            cat: 'xp',
            prio: 3,
            title: 'VIP dá +50% de XP e captura automática',
            detail: 'Custa 10 diamantes por 30 dias. Diamante vem dos votos (1 a cada 2 votos), da tag do Discord e de eventos. O bot nunca gasta diamante sozinho.',
        });
    }
    if (hours >= MIN_HOURS_FOR_RATES && num(stats.xpTrainerGained) > 0) {
        const perHour = num(stats.xpTrainerGained) / hours;
        out.push({
            id: 'xp-rate', cat: 'xp', prio: 3,
            title: `Ritmo atual: ${fmt(perHour)} XP de treinador por hora`,
            detail: 'Compare com o ranking de hunts acima: se outra área liberada render bem mais, troque.',
        });
    }
    return out;
}

// ----------------------------------------------------------------------------------------------------------
// Compras (com quantidades)
// ----------------------------------------------------------------------------------------------------------

/**
 * Planeja as compras para `horizonHours` de farm, pelo consumo real da sessão (ou pelo alvo configurado
 * quando ainda não há dado). Cura vem antes de bola: sem cura o farm para.
 * @returns {{ lines: Array<object>, total: number, budget: number, partial: boolean, basis: 'consumo'|'alvo' }}
 */
export function planPurchases(input) {
    const p = input.purchase || {};
    const stock = input.stock || {};
    const stats = input.stats || {};
    const hours = num(stats.hours);
    const H = Math.max(1, num(input.horizonHours, DEFAULT_HORIZON_HOURS));
    const hasRates = hours >= MIN_HOURS_FOR_RATES;
    const budget = Math.max(0, num(input.gold) - Math.max(0, num(input.reserve)));
    const stockOf = (kind, id) => num(kind === 'ball' ? stock.balls?.[id] : stock.items?.[id]);

    const wanted = [];
    const push = (kind, id, name, price, perHour, target) => {
        if (!(num(price) > 0) || id == null) return;
        const have = stockOf(kind, id);
        const need = hasRates && perHour > 0
            ? Math.ceil(perHour * H * SAFETY_MARGIN) - have
            : num(target) - have;
        if (need <= 0) return;
        wanted.push({ kind, id: Number(id), name, price: num(price), have, perHour: hasRates ? perHour : null, need: Math.min(MAX_SHOP_QTY, need) });
    };
    if (p.potionId) push('item', p.potionId, p.potionName || `Poção #${p.potionId}`, p.potionPrice, hasRates ? num(stats.potionsUsed) / hours : 0, p.targetPotions ?? 40);
    if (p.reviveId && p.restockRevive !== false) push('item', p.reviveId, p.reviveName || 'Revive', p.revivePrice, hasRates ? num(stats.revivesUsed) / hours : 0, p.targetRevives ?? 10);
    if (p.ballId) push('ball', p.ballId, BALLS[p.ballId]?.name || `Bola #${p.ballId}`, p.ballPrice ?? BALLS[p.ballId]?.price, hasRates ? num(stats.ballsThrown) / hours : 0, p.targetBalls ?? 50);

    let left = budget;
    let partial = false;
    const lines = [];
    for (const w of wanted) {
        const afford = Math.floor(left / w.price);
        const qty = Math.min(w.need, afford);
        if (qty < w.need) partial = true;
        if (qty <= 0) {
            lines.push({ ...w, qty: 0, cost: 0 });
            continue;
        }
        const cost = qty * w.price;
        left -= cost;
        lines.push({ ...w, qty, cost });
    }
    return { lines, total: budget - left, budget, partial, basis: hasRates ? 'consumo' : 'alvo', horizonHours: H };
}

export function advisePurchases(input) {
    const out = [];
    const plan = planPurchases(input);
    const buy = plan.lines.filter((l) => l.qty > 0);
    const blocked = plan.lines.filter((l) => l.qty <= 0);
    const basisTxt = plan.basis === 'consumo'
        ? `pelo seu consumo nesta sessão, para ~${plan.horizonHours} h de farm`
        : 'pelo estoque alvo da Automação (ainda sem consumo medido nesta sessão)';
    if (buy.length) {
        out.push({
            id: 'buy-plan',
            cat: 'compras',
            prio: buy.some((l) => l.have === 0) ? 1 : 2,
            title: `Comprar: ${buy.map((l) => `${fmt(l.qty)} ${l.name}`).join(', ')} (${fmt(plan.total)} gold)`,
            detail: `Calculado ${basisTxt}, guardando a reserva de ${fmt(input.reserve)} gold. ${buy.map((l) => `${l.name}: tem ${fmt(l.have)}${l.perHour != null ? `, gasta ~${l.perHour.toFixed(1)}/h` : ''}`).join('; ')}.${plan.partial ? ' O gold não cobre tudo: a cura foi priorizada.' : ''}`,
            action: { name: 'assistant-buy', payload: { lines: buy.map((l) => ({ kind: l.kind, id: l.id, qty: l.qty })) }, label: 'Comprar agora' },
            plan,
        });
    } else if (blocked.length) {
        out.push({
            id: 'buy-blocked',
            cat: 'alerta',
            prio: 1,
            title: 'Falta gold para repor o estoque',
            detail: `Precisa de ${blocked.map((l) => `${fmt(l.need)} ${l.name}`).join(', ')}, mas o gold acima da reserva (${fmt(plan.budget)}) não paga nenhuma. Baixe a reserva ou farme gold numa hunt mais fácil.`,
        });
    } else {
        out.push({
            id: 'buy-none', cat: 'compras', prio: 3,
            title: 'Estoque em dia: não precisa comprar agora',
            detail: `Bolas e curas cobrem ${basisTxt}.`,
        });
    }

    // Custo por captura: a Poke Ball rende mais captura por gold em Pokémon comum.
    const ballId = Number(input.purchase?.ballId || 0);
    if (ballId > 1 && num(input.hunt?.level) > 0 && num(input.hunt?.level) < 50 && !input.preferredBallFixed) {
        const per = (id) => (BALLS[id]?.price || 0) / (FIRST_STAGE_CATCH_PCT[id] || 1);
        out.push({
            id: 'buy-ball-tip',
            cat: 'compras',
            prio: 3,
            title: `Em hunt baixa, Poke Ball sai ${(per(ballId) / per(1)).toFixed(1)}x mais barata por captura que ${BALLS[ballId]?.name}`,
            detail: 'Cada bola melhor aumenta a chance, mas custa bem mais. Use a bola forte só quando a captura importa (shiny, raro).',
        });
    }

    const stats = input.stats || {};
    const hours = num(stats.hours);
    if (hours >= 0.5 && num(stats.goldGained) - num(stats.spentGold) < 0) {
        out.push({
            id: 'buy-loss',
            cat: 'alerta',
            prio: 1,
            title: 'Esta hunt está dando prejuízo',
            detail: `Nesta sessão: +${fmt(stats.goldGained)} de loot e -${fmt(stats.spentGold)} em bolas e curas. Desça para uma hunt onde o ativo apanha menos, ou economize bolas.`,
        });
    }
    return out;
}

// ----------------------------------------------------------------------------------------------------------
// Rotina diária
// ----------------------------------------------------------------------------------------------------------

export function adviseDaily(input) {
    const out = [];
    const d = input.daily || {};
    if (d.passClaimable) {
        out.push({ id: 'daily-pass', cat: 'diario', prio: 1, title: 'Passe de Batalha liberado', detail: 'Resgate hoje: faltar um dia volta a trilha ao Dia 1.', action: { name: 'pass', payload: {}, label: 'Resgatar' } });
    }
    if (d.preyAvailable) {
        out.push({ id: 'daily-prey', cat: 'diario', prio: 2, title: 'Cartela grátis do Prey disponível', detail: 'Escolhe uma espécie da sua hunt para bônus até a virada das 18:00.', action: { name: 'prey', payload: {}, label: 'Rolar Prey' } });
    }
    if (d.voteAvailable) {
        out.push({ id: 'daily-vote', cat: 'diario', prio: 1, title: 'Voto diário liberado', detail: 'Cada 2 votos dão 1 diamante. O voto é feito por você: o bot só abre o site com o seu nick.', action: { name: 'open-vote', payload: {}, label: 'Abrir site de votação' } });
    }
    if (num(d.incubatorFree) > 0 && num(d.incubatorEggs) > 0) {
        out.push({ id: 'daily-egg', cat: 'diario', prio: 2, title: 'Chocadeira com espaço livre', detail: `${d.incubatorEggs} ovo(s) na mochila e ${d.incubatorFree} vaga(s). Ovo choca até offline.`, action: { name: 'incubator-run', payload: {}, label: 'Chocar' } });
    }
    if (num(d.sacrificePts) >= 50 || d.affiliatePending) {
        out.push({ id: 'daily-claims', cat: 'diario', prio: 2, title: 'Recompensas para recolher', detail: [d.affiliatePending ? 'comissão de afiliado' : '', num(d.sacrificePts) >= 50 ? `${fmt(d.sacrificePts)} pontos de sacrifício` : ''].filter(Boolean).join(' e ') + '.', action: { name: 'claim-all', payload: {}, label: 'Recolher' } });
    }
    return out;
}

// ----------------------------------------------------------------------------------------------------------
// Junta tudo
// ----------------------------------------------------------------------------------------------------------

/** Avisos do servidor ou mensagens fixadas do chat que falam de evento/bônus. */
export function adviseChat(input = {}) {
    const events = Array.isArray(input.chatEvents) ? input.chatEvents : [];
    return events.slice(-2).map((e, i) => ({
        id: `chat-evento-${i}`,
        cat: 'xp',
        prio: 2,
        title: e.kind === 'fixada' ? 'Mensagem fixada no chat fala de evento' : 'Aviso do servidor fala de evento',
        detail: `"${e.text}" Confira se vale trocar a hunt ou o time enquanto durar.`,
    }));
}

const CAT_ORDER = { alerta: 0, diario: 1, hunt: 2, time: 3, compras: 4, xp: 5 };

export function buildRecommendations(input = {}) {
    const items = [];
    if (input.manual?.active) {
        items.push({
            id: 'manual-on',
            cat: 'alerta',
            prio: 3,
            title: 'Você está no controle desta conta',
            detail: 'O bot não manda nenhum comando ao jogo nesta conta enquanto você joga; as dicas continuam aparecendo.',
            action: { name: 'manual-release', payload: {}, label: 'Devolver ao bot' },
        });
    }
    if (!input.online) {
        items.push({
            id: 'offline',
            cat: 'alerta',
            prio: 1,
            title: 'Conta desconectada',
            detail: 'Sem conexão não há como ler o jogo. Inicie o farm ou abra o jogo embutido.',
            action: { name: 'start', payload: {}, label: 'Conectar' },
        });
    }
    for (const fn of [adviseDaily, adviseHunt, adviseTeam, advisePurchases, adviseXp, adviseChat, adviseStones]) {
        try {
            items.push(...fn(input));
        } catch {
            // Um conselho com dado estranho não derruba os outros.
        }
    }
    items.sort((a, b) => (a.prio - b.prio) || ((CAT_ORDER[a.cat] ?? 9) - (CAT_ORDER[b.cat] ?? 9)));
    const top = items.find((i) => i.prio === 1) || items[0] || null;
    return {
        generatedAt: num(input.nowMs, Date.now()),
        summary: top ? top.title : 'Tudo em dia nesta conta.',
        counts: { now: items.filter((i) => i.prio === 1).length, total: items.length },
        items,
    };
}
