// "Decisões": explica, em português simples, como o bot está configurado nesta conta, por que cada escolha
// foi feita e o que o Assistente recomenda no lugar quando há coisa melhor. Funções puras, só leitura.

import { shouldOptimizePotion } from '../protocol-engine.mjs';
import { pickBestHunt } from './advisor.mjs';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const fmt = (n) => Math.round(num(n)).toLocaleString('pt-BR');
const OBJECTIVE = {
    xp: { key: 'xpPokemonH', label: 'XP/h', name: 'mais XP' },
    ouro: { key: 'ouroH', label: 'gold/h', name: 'mais gold' },
    drop: { key: 'killsH', label: 'abates/h', name: 'drop raro' },
};
const BALL_NAMES = { 1: 'Poké Ball', 2: 'Great Ball', 3: 'Super Ball', 4: 'Ultra Ball' };

/** Por que esta bola: segue a mesma regra de `resolveRestockBallId`. */
export function explainBall(config = {}, gold = 0, huntLevel = 0) {
    const pref = config?.preferredBall || 'auto';
    if (pref !== 'auto') return 'Você escolheu essa bola nas configurações.';
    const g = num(gold);
    if (config?.ballEconomy) return g >= 50_000 ? 'Modo economia de bolas: Great Ball porque o gold passou de 50 mil.' : 'Modo economia de bolas: Poké Ball, a mais barata.';
    const ultraAt = config?.highLevelUltraThreshold ?? 50;
    if (num(huntLevel) >= ultraAt && g >= 50_000) return `Hunt nível ${huntLevel} (a partir do ${ultraAt}) com mais de 50 mil de gold: Ultra Ball para não perder captura.`;
    if (g >= 2_500_000) return 'Gold acima de 2,5 milhões: Ultra Ball compensa.';
    if (g >= 300_000) return 'Gold acima de 300 mil: Super Ball tem melhor custo por captura.';
    if (g >= 50_000) return 'Gold acima de 50 mil: Great Ball.';
    return 'Gold abaixo de 50 mil: Poké Ball, a mais barata, para não gastar a reserva.';
}

export function explainPotion(config = {}, potionName = '') {
    if (shouldOptimizePotion(config)) return `${potionName} é a cura com menor custo por HP para o HP do seu Pokémon ativo.`;
    if (Number(config?.restockPotionId || 0) > 0) return 'Você escolheu essa poção nas configurações.';
    return 'É a primeira da sua lista de poções preferidas.';
}

function onOff(v) {
    return v ? 'ligado' : 'desligado';
}

/**
 * @param {object} input Retrato da conta (buildAdvisorInput).
 * @param {object} config Configuração da conta.
 * @param {object|null} state Estado do jogo (para as automações do próprio jogo).
 * @returns {{ items: Array<{ id, topic, current, why, recommend?, action? }> }}
 */
export function buildDecisions(input = {}, config = {}, state = null) {
    const items = [];
    const obj = OBJECTIVE[input.objective] || OBJECTIVE.xp;

    items.push({
        id: 'controle',
        topic: 'Quem controla',
        current: input.manual?.active ? 'Você' : 'O bot',
        why: input.manual?.active
            ? 'Você assumiu a conta (ou mexeu no jogo dela). O bot não manda nenhum comando aqui até devolver.'
            : 'Conta no automático. Se você clicar ou digitar no jogo desta conta, o bot pausa sozinho.',
    });

    items.push({
        id: 'objetivo',
        topic: 'Objetivo',
        current: obj.name,
        why: 'Escolhido nas preferências do Assistente. Ele decide qual hunt é melhor e o que comprar.',
    });

    const hunt = input.hunt;
    const ranking = Array.isArray(input.ranking) ? input.ranking : [];
    const best = pickBestHunt(ranking, { trainerLevel: input.trainerLevel, objective: input.objective });
    const cur = hunt ? ranking.find((h) => h.slug === hunt.slug) : null;
    if (hunt) {
        const d = {
            id: 'hunt',
            topic: 'Hunt',
            current: `${hunt.name}${hunt.level ? ` (nv ${hunt.level})` : ''}`,
            why: cur
                ? `Rende uns ${fmt(cur[obj.key])} ${obj.label} com o seu Pokémon ativo${cur.unsafe ? ', mas o Assistente considera ela arriscada para ele' : ' e é segura para ele'}.`
                : 'Hunt atual da conta. Ainda sem números dela para comparar.',
        };
        if (config?.huntLockSlug) {
            d.why = `Você escolheu esta hunt, então o bot não troca sozinho. ${d.why}`;
        }
        if (best && best.slug !== hunt.slug) {
            const gain = cur && num(cur[obj.key]) > 0 ? Math.round(((num(best[obj.key]) / num(cur[obj.key])) - 1) * 100) : null;
            if (gain == null || gain >= 5 || cur?.unsafe) {
                d.recommend = `Recomendo ${best.name} (nv ${best.level}): ${fmt(best[obj.key])} ${obj.label}${gain != null && gain > 0 ? `, +${gain}%` : ''}${cur?.unsafe ? ' e sem risco para o ativo' : ''}.`;
                d.action = { name: 'set-hunt', payload: { slug: best.slug }, label: `Ir para ${best.name}` };
            }
        } else if (best && best.slug === hunt.slug) {
            d.why += ' É a melhor hunt segura liberada para o seu objetivo agora.';
        }
        items.push(d);
    } else {
        items.push({
            id: 'hunt',
            topic: 'Hunt',
            current: 'Nenhuma',
            why: 'A conta não está caçando agora.',
            ...(best ? { recommend: `Recomendo ${best.name} (nv ${best.level}).`, action: { name: 'set-hunt', payload: { slug: best.slug }, label: `Ir para ${best.name}` } } : {}),
        });
    }

    if (input.active) {
        const a = input.active;
        const tipos = (a.types || []).join('/');
        const sazonal = input.seasonal?.type;
        const bate = sazonal && (a.types || []).map((t) => String(t).toUpperCase()).includes(String(sazonal).toUpperCase());
        items.push({
            id: 'ativo',
            topic: 'Pokémon ativo',
            current: `${a.name} nv ${a.level}${a.hpPct == null ? '' : ` · HP ${Math.round(a.hpPct)}%`}`,
            why: `É quem luta na hunt${tipos ? ` (tipo ${tipos})` : ''}.${sazonal ? (bate ? ` Combina com o Dia Sazonal (${sazonal}), que dá bônus.` : ` O Dia Sazonal hoje é ${sazonal}.`) : ''}`,
        });
    }

    const p = input.purchase || {};
    items.push({
        id: 'bola',
        topic: 'Bola para capturar e repor',
        current: BALL_NAMES[p.ballId] || `Bola #${p.ballId}`,
        why: explainBall(config, input.gold, hunt?.level || 0),
    });
    items.push({
        id: 'pocao',
        topic: 'Poção para repor',
        current: p.potionName || '-',
        why: explainPotion(config, p.potionName || 'Essa poção'),
    });

    const restockOn = config?.restockEnabled !== false;
    items.push({
        id: 'compras',
        topic: 'Compras automáticas',
        current: restockOn ? `ligadas · reserva de ${fmt(input.reserve)} gold` : 'desligadas',
        why: restockOn
            ? `Repõe quando o estoque fica baixo. Metas: ${fmt(p.targetBalls)} bolas, ${fmt(p.targetPotions)} poções${p.restockRevive ? `, ${fmt(p.targetRevives)} revives` : ''}. Nunca gasta abaixo da reserva. O Assistente calcula a compra para ${fmt(input.horizonHours)} h pelo consumo real da sessão.`
            : 'Você desligou a reposição. O Assistente só sugere o que comprar.',
    });

    const auto = state?.automation || {};
    items.push({
        id: 'jogo-auto',
        topic: 'Automação do próprio jogo',
        current: `poção ${onOff(auto.autoPotion !== false)}, revive ${onOff(auto.autoRevive !== false)}, voltar à hunt ${onOff(auto.autoVoltarHunt !== false)}`,
        why: 'São opções do jogo (permitidas pelos Termos). O bot só lê e mantém o que você deixou.',
    });

    items.push({
        id: 'rotina',
        topic: 'Rotina do dia',
        current: `compras ${onOff(config?.assistantRoutineBuy !== false)}, trocar hunt ${onOff(config?.assistantRoutineHunt === true)}`,
        why: 'O "Iniciar dia" resgata Passe, recompensas, Prey e chocadeira, e abre o site de votação para você votar.',
    });

    return { items };
}
