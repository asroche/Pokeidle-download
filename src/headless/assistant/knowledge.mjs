// Conhecimento do jogo usado pelo Assistente.
//
// Tudo aqui veio da pesquisa registrada em docs/CONHECIMENTO-POKEIDLE.md (wiki do jogo, guias de fãs e Termos),
// conferida em 07/12/2026. O jogo muda com patches: quando o servidor manda um valor (preço, nível de área,
// tabela de tipos), o Assistente usa o do servidor e só cai nestes números quando não tem outro.

/** Nível do treinador em que cada região ou sistema abre. */
export const UNLOCKS = Object.freeze([
    { level: 10, key: 'passe', label: 'Passe de Batalha, chat e /hunt' },
    { level: 150, key: 'outland', label: 'Outland, Ginásios e PvP Ranqueado' },
    { level: 200, key: 'johto', label: 'Johto' },
    { level: 300, key: 'boss-kanto', label: 'Bosses de Kanto (Articuno, Moltres, Zapdos)' },
    { level: 500, key: 'hoenn', label: 'Hoenn e Orre (Orre pede Z-Move e TM AoE)' },
    { level: 650, key: 'boss-johto', label: 'Bosses de Johto' },
    { level: 1_000, key: 'sinnoh', label: 'Sinnoh' },
    { level: 5_000, key: 'unova', label: 'Unova (começa a cair Fragmento de Ovo Shiny)' },
    { level: 10_000, key: 'kalos', label: 'Kalos' },
    { level: 25_000, key: 'alola', label: 'Alola' },
    { level: 40_000, key: 'galar', label: 'Galar' },
    { level: 75_000, key: 'paldea', label: 'Paldea' },
]);

/** Próximo desbloqueio acima do nível atual, ou null se já abriu tudo. */
export function nextUnlock(trainerLevel) {
    const lv = Number(trainerLevel) || 0;
    return UNLOCKS.find((u) => u.level > lv) || null;
}

/** Multiplicadores de tipo dentro das hunts (mais fortes que no jogo de origem). */
export const HUNT_TYPE_MULT = Object.freeze({ 0.5: 0.333, 1: 1, 2: 2.5, 4: 5.5 });

/** Selvagens das hunts têm 5x HP e batem 1,8x mais forte. */
export const WILD_HP_MULT = 5;
export const WILD_DMG_MULT = 1.8;

/** Bolas compradas com gold: preço de referência e multiplicador de captura. */
export const BALLS = Object.freeze({
    1: { id: 1, name: 'Poke Ball', price: 5, mult: 1 },
    2: { id: 2, name: 'Great Ball', price: 20, mult: 2 },
    3: { id: 3, name: 'Super Ball', price: 50, mult: 3 },
    4: { id: 4, name: 'Ultra Ball', price: 130, mult: 4 },
});

/** Chance de captura por corpo do 1º estágio (ex.: Bulbasaur), em %. Base para comparar custo por captura. */
export const FIRST_STAGE_CATCH_PCT = Object.freeze({ 1: 0.37, 2: 0.73, 3: 1.10, 4: 1.46, 5: 2.93 });

export const SHINY_ODDS = 24_000;
export const BODY_WINDOW_SEC = 30;
export const TEAM_SIZE = 5;
/** Um Pokémon só luta se estiver até 5 níveis acima do treinador (o inicial é exceção). */
export const MAX_LEVEL_ABOVE_TRAINER = 5;
/** Desmaiar o time inteiro custa 10% do XP do nível atual. */
export const BLACKOUT_XP_LOSS_PCT = 10;

/** Fontes diárias de recompensa. `auto` diz se o bot pode resgatar sozinho. */
export const DAILY_SOURCES = Object.freeze([
    { key: 'passe', label: 'Passe de Batalha', auto: true, note: 'Um resgate por dia de login; faltar um dia volta a trilha ao Dia 1. Abre no nível 10.' },
    { key: 'prey', label: 'Prey (cartela grátis)', auto: true, note: 'Bônus contra uma espécie até a virada das 18:00 (Brasília).' },
    { key: 'recompensas', label: 'Afiliado e Sacrifício', auto: true, note: 'Recolhe comissão de afiliado e pontos de sacrifício (a partir de 50).' },
    { key: 'chocadeira', label: 'Chocadeira', auto: true, note: 'Ovos chocam mesmo offline (6, 12 ou 24 h).' },
    { key: 'voto', label: 'Vote & Ganhe (IdleHub)', auto: false, note: '1 voto por dia; cada 2 votos dão 1 diamante. O voto é sempre seu: o bot só abre o site.' },
    { key: 'discord', label: 'Tag IDLE no Discord', auto: false, note: '5 diamantes na 1ª vez e mais 5 a cada 10 dias seguidos (conta do Discord com mais de 1 ano).' },
]);

/** Iniciais: todos nascem iguais (qualidade 1,6, IV 27). O que muda é o tipo e a linha evolutiva. */
export const STARTERS = Object.freeze([
    {
        key: 'squirtle', name: 'Squirtle', type: 'WATER', final: 'Blastoise', evolveAt: [40, 80],
        base: 3.0,
        why: 'Começo mais tranquilo: Geodude e Diglett até o 40, Rhyhorn e Onix até o 80. Blastoise é tier A de farm e segura hunts de água até nível alto.',
        route: [
            { from: 1, to: 20, hunt: 'Geodude' },
            { from: 20, to: 40, hunt: 'Diglett' },
            { from: 40, to: 80, hunt: 'Rhyhorn / Onix' },
            { from: 80, to: 150, hunt: 'Charizard (Blastoise bate x2,5)' },
            { from: 150, to: 200, hunt: 'Outland: Ancient Pupitar' },
        ],
    },
    {
        key: 'bulbasaur', name: 'Bulbasaur', type: 'GRASS', final: 'Venusaur', evolveAt: [40, 80],
        base: 2.7,
        why: 'Grama bate x5,5 em Geodude (Pedra/Terra) e passa fácil pelo começo. Venusaur é tier B: rende bem na rota de Rhyhorn e Onix.',
        route: [
            { from: 1, to: 20, hunt: 'Geodude' },
            { from: 20, to: 40, hunt: 'Diglett' },
            { from: 40, to: 80, hunt: 'Rhyhorn' },
            { from: 80, to: 150, hunt: 'Rhydon / Onix' },
            { from: 150, to: 200, hunt: 'Outland: Ancient Pupitar' },
        ],
    },
    {
        key: 'charmander', name: 'Charmander', type: 'FIRE', final: 'Charizard', evolveAt: [40, 80],
        base: 2.5,
        why: 'Mais lento no começo (Fogo apanha de Água e Pedra), mas Charizard é o tier A mais usado e limpa mapa rápido depois do 500.',
        route: [
            { from: 1, to: 20, hunt: 'Paras (Caterpie e Weedle também)' },
            { from: 20, to: 40, hunt: 'Bulbasaur' },
            { from: 40, to: 80, hunt: 'Ivysaur / Parasect' },
            { from: 80, to: 150, hunt: 'Parasect / Magneton' },
            { from: 150, to: 200, hunt: 'Outland: Furious Scizor' },
        ],
    },
]);

/** Boosts da loja (diamantes) e o que valem. Só informativo: o bot nunca compra com diamante. */
export const BOOSTS = Object.freeze([
    { key: 'vip', label: 'VIP', effect: '+50% XP (treinador e Pokémon) e captura automática', cost: '10 diamantes / 30 dias' },
    { key: 'xp-trainer', label: 'XP Boost Treinador', effect: 'x1,5 XP do treinador', cost: 'loja' },
    { key: 'xp-pokemon', label: 'XP Boost Pokémon', effect: 'x1,5 XP do Pokémon', cost: 'loja' },
    { key: 'loot', label: 'Loot Boost', effect: 'x1,4 loot', cost: '6 diamantes / 1 h, 58 / 24 h' },
    { key: 'capture', label: 'Capture Boost', effect: 'x2 captura (teto 10%)', cost: 'loja' },
    { key: 'lure', label: 'Shiny Secret Lure', effect: 'shiny de 1/24.000 para 1/12.000', cost: 'loja' },
]);

/** Desmaios por hora a partir dos quais a hunt é considerada pesada demais. */
export const DEATHS_PER_HOUR_LIMIT = 2;
/** Ganho mínimo (fração) para valer a pena trocar de hunt. Evita trocar por diferença de estimativa. */
export const HUNT_SWAP_MIN_GAIN = 0.15;
