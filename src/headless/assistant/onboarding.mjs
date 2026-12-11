// Guia de início para conta nova: qual inicial escolher, o que comprar com o primeiro gold e o que fazer
// até o nível 150. O guia só recomenda: a escolha do inicial e o tutorial ficam com você, na tela do jogo.

import { BALLS, STARTERS, nextUnlock } from './knowledge.mjs';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const fmt = (n) => Math.round(num(n)).toLocaleString('pt-BR');
const SMALL_POTION = { id: 200, name: 'Small Potion', price: 50 };

/** A conta ainda está no começo (sem time ou abaixo do nível 10, quando abre o Passe). */
export function isNewAccount({ trainerLevel = 0, pokemons = [] } = {}) {
    return num(trainerLevel) < 10 || !Array.isArray(pokemons) || pokemons.length === 0;
}

/**
 * Ordena os 3 iniciais para hoje.
 * @param {object} [opts]
 * @param {string|null} [opts.seasonalType] Tipo do Dia Sazonal (vale até as 18:00 de Brasília).
 * @param {'facil'|'longo'} [opts.goal] facil = começo mais rápido; longo = melhor no fim de jogo.
 */
export function recommendStarter({ seasonalType = null, goal = 'facil' } = {}) {
    const day = String(seasonalType || '').toUpperCase();
    const ranked = STARTERS.map((s) => {
        let score = s.base;
        const reasons = [s.why];
        if (day && day === s.type) {
            score += 1;
            reasons.push(`Hoje é Dia Sazonal de ${day}: ${s.name} começa batendo 2x mais forte nas hunts até a virada das 18:00.`);
        }
        if (goal === 'longo' && s.key === 'charmander') {
            score += 0.6;
            reasons.push('Pensando no longo prazo, Charizard é o inicial mais usado no ranking e no PvP.');
        }
        return { key: s.key, name: s.name, type: s.type, final: s.final, score: Number(score.toFixed(2)), reasons, route: s.route };
    }).sort((a, b) => b.score - a.score);
    return { best: ranked[0], ranked };
}

/**
 * Divide o primeiro gold entre cura e bola. Cura vem primeiro (sem ela o "Voltar para a hunt" pausa),
 * Poke Ball é a bola com mais captura por gold em Pokémon comum, e sobra uma reserva.
 */
export function firstPurchases(gold, { potions = 0, balls = 0 } = {}) {
    const g = Math.max(0, Math.floor(num(gold)));
    const potionBudget = Math.floor(g * 0.5);
    const wantPotions = Math.max(0, 30 - num(potions));
    const potionQty = Math.min(wantPotions, Math.floor(potionBudget / SMALL_POTION.price));
    const afterPotions = g - potionQty * SMALL_POTION.price;
    const wantBalls = Math.max(0, 200 - num(balls));
    const ballQty = Math.min(wantBalls, Math.floor((afterPotions * 0.8) / BALLS[1].price));
    const cost = potionQty * SMALL_POTION.price + ballQty * BALLS[1].price;
    return {
        lines: [
            ...(potionQty > 0 ? [{ kind: 'item', id: SMALL_POTION.id, name: SMALL_POTION.name, qty: potionQty, cost: potionQty * SMALL_POTION.price }] : []),
            ...(ballQty > 0 ? [{ kind: 'ball', id: 1, name: BALLS[1].name, qty: ballQty, cost: ballQty * BALLS[1].price }] : []),
        ],
        cost,
        reserve: g - cost,
    };
}

/**
 * Plano passo a passo para uma conta nova. `done` marca o que o estado da conta já mostra como feito.
 */
export function buildOnboardingPlan({
    trainerLevel = 0, gold = 0, potions = 0, balls = 0, seasonalType = null, goal = 'facil',
    starterKey = null, voteAvailable = false, passClaimable = false,
} = {}) {
    const lv = num(trainerLevel);
    const rec = recommendStarter({ seasonalType, goal });
    const starter = (starterKey && rec.ranked.find((s) => s.key === starterKey)) || rec.best;
    const leg = starter.route.find((r) => lv >= r.from && lv < r.to) || starter.route[starter.route.length - 1];
    const buy = firstPurchases(gold, { potions, balls });
    const unlock = nextUnlock(lv);

    const steps = [
        {
            id: 'starter',
            title: starterKey ? `Inicial: ${starter.name}` : `Escolha ${starter.name} como inicial`,
            detail: starterKey
                ? `Você começou com ${starter.name}. Rota: ${starter.route.map((r) => `${r.from}-${r.to} ${r.hunt}`).join(' · ')}.`
                : `${starter.reasons.join(' ')} Os três nascem iguais (qualidade 1,6, IV 27): o que muda é o tipo. Alternativas: ${rec.ranked.filter((s) => s.key !== starter.key).map((s) => s.name).join(' e ')}.`,
            done: Boolean(starterKey) || lv > 1,
        },
        {
            id: 'tutorial',
            title: 'Siga o guia do jogo até o fim',
            detail: 'O tutorial ensina o Mapa, a captura e o Centro. Leva poucos minutos e não precisa pular.',
            done: lv >= 3,
        },
        {
            id: 'auto',
            title: 'Confira a Automação do jogo',
            detail: 'Deixe ligados Usar Revive, Usar Poções e Voltar para a hunt, com poção abaixo de 30% de HP. Sem poção ou revive o "Voltar para a hunt" pausa.',
            done: false,
        },
        {
            id: 'buy',
            title: buy.lines.length
                ? `Compre ${buy.lines.map((l) => `${fmt(l.qty)} ${l.name}`).join(' e ')} (${fmt(buy.cost)} gold)`
                : 'Primeiro gold: guarde para poções e Poke Balls',
            detail: `Com ${fmt(gold)} gold: cura primeiro, depois Poke Ball (a bola com mais captura por gold em Pokémon comum), sobrando ${fmt(buy.reserve)} de reserva.`,
            done: buy.lines.length === 0 && num(potions) >= 20 && num(balls) >= 50,
            action: buy.lines.length ? { name: 'assistant-buy', payload: { lines: buy.lines.map(({ kind, id, qty }) => ({ kind, id, qty })) }, label: 'Comprar agora' } : undefined,
        },
        {
            id: 'hunt',
            title: `Hunt agora (Nv ${fmt(lv)}): ${leg.hunt}`,
            detail: 'Fique onde seu tipo bate pelo menos x2 (vira x2,5 na hunt). Se o time cair, desça: cada queda do time inteiro custa 10% do XP do nível.',
            done: false,
        },
        {
            id: 'vote',
            title: 'Vote todo dia no IdleHub',
            detail: 'Cada 2 votos dão 1 diamante; 10 diamantes compram 30 dias de VIP (+50% XP e captura automática). O voto é seu: o bot só abre o site.',
            done: !voteAvailable && lv >= 1,
            action: voteAvailable ? { name: 'open-vote', payload: {}, label: 'Abrir votação' } : undefined,
        },
        {
            id: 'pass',
            title: lv >= 10 ? 'Resgate o Passe todo dia' : 'No nível 10 abre o Passe de Batalha',
            detail: 'Um resgate por dia de login, 30 dias. Faltar um dia volta ao Dia 1. O dia 30 grátis dá Boss Token, 5 milhões de gold e 50 Beast Balls.',
            done: lv >= 10 && !passClaimable,
            action: passClaimable ? { name: 'pass', payload: {}, label: 'Resgatar' } : undefined,
        },
        {
            id: 'evolve',
            title: `Evolua no 40 e no 80 (${starter.final} no 80)`,
            detail: 'A forma final é a que segura as hunts maiores. Evolução não tem volta.',
            done: lv >= 80,
        },
    ];
    if (unlock) {
        steps.push({
            id: 'next',
            title: `Meta: nível ${fmt(unlock.level)}`,
            detail: `Abre ${unlock.label}.`,
            done: false,
        });
    }
    return { starter, alternatives: rec.ranked, steps, purchases: buy };
}
