// Planos e recursos liberados.
//
// Esta versão é a do dono: tudo liberado, sem login nem pagamento. A versão para o público vai ter login e
// assinatura (Pix); quando ela existir, `resolveEntitlements` passa a receber o plano vindo do servidor de
// licenças e a tela inicial já mostra só o que o plano libera. Nenhuma parte do bot precisa mudar para isso:
// cada recurso pergunta `has(feature)`.

export const FEATURES = Object.freeze([
    { key: 'assistente', label: 'Assistente', desc: 'Dicas por conta: hunt, time, XP e compras com quantidades.' },
    { key: 'rotina', label: 'Rotina diária', desc: 'Botão Iniciar dia: passe, prey, recompensas, chocadeira, compras e voto.' },
    { key: 'farm', label: 'Farm automático', desc: 'Captura, restock, Centro e troca de hunt no Modo Eco.' },
    { key: 'inicio', label: 'Guia de início', desc: 'Inicial, primeiras compras e rota até o nível 150 para conta nova.' },
    { key: 'mercado', label: 'Mercado', desc: 'Consultor de economia, sniper e anúncios.' },
    { key: 'alertas', label: 'Alertas', desc: 'Shiny, morte, erros e relatório diário no Discord/Telegram.' },
]);

export const PLANS = Object.freeze({
    dono: { label: 'Versão do dono', features: FEATURES.map((f) => f.key), maxAccounts: 4 },
});

export function resolveEntitlements({ plan = 'dono' } = {}) {
    const p = PLANS[plan] || PLANS.dono;
    const set = new Set(p.features);
    return {
        plan: PLANS[plan] ? plan : 'dono',
        label: p.label,
        maxAccounts: Math.min(4, p.maxAccounts),
        features: FEATURES.map((f) => ({ ...f, enabled: set.has(f.key) })),
        has: (key) => set.has(key),
    };
}
