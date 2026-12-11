// Rotina diária ("Iniciar dia"): verifica e faz, em ordem e com calma, o que a conta tem para o dia.
//
// Uma rotina por conta. Cada passo:
//   check()  -> diz se ainda falta (todo), se já está feito (done) ou se não se aplica (skip);
//   run()    -> faz o passo (manda o comando ao jogo ou abre o site para você);
//   confirm()-> (opcional) confirma no estado do jogo que deu certo.
// Entre um passo e outro a rotina espera `gapMs`, para não mandar comando em rajada.
// Se você assumir a conta no meio, a rotina pausa e continua quando você devolver.
// Passos `manual` nunca são feitos pelo bot: ele só abre o caminho (ex.: o site de votação) e espera você.

export const STEP_STATUS = Object.freeze({
    PENDING: 'pending', RUNNING: 'running', DONE: 'done', SKIPPED: 'skipped',
    WAITING_USER: 'waiting-user', FAILED: 'failed', PAUSED: 'paused', INFO: 'info',
});

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createDailyRoutine({
    now = Date.now,
    sleep = defaultSleep,
    gapMs = 1_500,
    pollMs = 500,
    confirmTimeoutMs = 8_000,
    onChange = () => {},
} = {}) {
    let state = { running: false, startedAt: 0, finishedAt: 0, steps: [], result: '' };
    let stopRequested = false;
    let runId = 0;

    const emit = () => {
        try { onChange(snapshot()); } catch { /* quem escuta não derruba a rotina */ }
    };
    const setStep = (id, patch) => {
        state.steps = state.steps.map((s) => (s.id === id ? { ...s, ...patch } : s));
        emit();
    };
    const snapshot = () => ({
        running: state.running,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
        result: state.result,
        steps: state.steps.map((s) => ({ ...s })),
    });

    const waitWhileHeld = async (ctx, step, myRun) => {
        let paused = false;
        while (!stopRequested && myRun === runId && ctx.isHeld?.()) {
            if (!paused) {
                paused = true;
                setStep(step.id, { status: STEP_STATUS.PAUSED, detail: 'Pausado: você está jogando nesta conta. Continua quando você devolver.' });
            }
            await sleep(pollMs);
        }
    };

    const confirmStep = async (ctx, def, myRun) => {
        if (typeof def.confirm !== 'function') return true;
        const deadline = now() + (def.confirmTimeoutMs ?? confirmTimeoutMs);
        while (!stopRequested && myRun === runId) {
            try {
                if (def.confirm(ctx)) return true;
            } catch { /* tenta de novo */ }
            if (now() >= deadline) return false;
            await sleep(pollMs);
        }
        return false;
    };

    /**
     * @param {Array<object>} defs Passos (ver buildDailySteps).
     * @param {object} ctx Contexto com `isHeld()` e o que os passos usam.
     */
    const start = async (defs, ctx = {}) => {
        if (state.running) return snapshot();
        stopRequested = false;
        runId += 1;
        const myRun = runId;
        state = {
            running: true,
            startedAt: now(),
            finishedAt: 0,
            result: '',
            steps: defs.map((d) => ({ id: d.id, label: d.label, kind: d.kind || 'auto', status: STEP_STATUS.PENDING, detail: '' })),
        };
        emit();

        let failed = 0;
        let waiting = 0;
        for (const def of defs) {
            if (stopRequested || myRun !== runId) break;
            await waitWhileHeld(ctx, def, myRun);
            if (stopRequested || myRun !== runId) break;

            let check;
            try {
                check = def.check ? def.check(ctx) : { status: 'todo' };
            } catch (err) {
                check = { status: 'skip', detail: `Não deu para verificar: ${err?.message || err}` };
            }
            if (def.kind === 'info') {
                setStep(def.id, { status: STEP_STATUS.INFO, detail: check?.detail || '' });
                continue;
            }
            if (check?.status === 'done') {
                setStep(def.id, { status: STEP_STATUS.DONE, detail: check.detail || 'Já estava feito.' });
                continue;
            }
            if (check?.status === 'skip') {
                setStep(def.id, { status: STEP_STATUS.SKIPPED, detail: check.detail || '' });
                continue;
            }

            setStep(def.id, { status: STEP_STATUS.RUNNING, detail: check?.detail || '' });
            let res;
            try {
                res = await def.run(ctx);
            } catch (err) {
                res = { ok: false, detail: err?.message || String(err) };
            }
            if (def.kind === 'manual') {
                waiting += 1;
                setStep(def.id, { status: STEP_STATUS.WAITING_USER, detail: res?.detail || 'Sua vez: conclua no site que abriu.' });
            } else if (!res?.ok) {
                failed += 1;
                setStep(def.id, { status: STEP_STATUS.FAILED, detail: res?.detail || 'O jogo não aceitou o comando.' });
            } else if (await confirmStep(ctx, def, myRun)) {
                setStep(def.id, { status: STEP_STATUS.DONE, detail: res.detail || 'Feito.' });
            } else if (stopRequested || myRun !== runId) {
                break;
            } else {
                // Comando saiu, mas o jogo ainda não mostrou o resultado: não repete para não gastar à toa.
                setStep(def.id, { status: STEP_STATUS.DONE, detail: `${res.detail || 'Enviado.'} (o jogo ainda não confirmou)` });
            }
            if (gapMs > 0) await sleep(gapMs);
        }

        if (myRun === runId) {
            state.running = false;
            state.finishedAt = now();
            state.result = stopRequested
                ? 'Rotina interrompida.'
                : failed > 0 ? `Rotina terminou com ${failed} passo(s) sem sucesso.`
                    : waiting > 0 ? `Rotina feita. Falta${waiting > 1 ? 'm' : ''} ${waiting} passo(s) seu(s).`
                        : 'Rotina do dia concluída.';
            for (const s of state.steps) {
                if (s.status === STEP_STATUS.PENDING || s.status === STEP_STATUS.RUNNING || s.status === STEP_STATUS.PAUSED) {
                    s.status = STEP_STATUS.SKIPPED;
                    s.detail = s.detail || 'Não executado.';
                }
            }
            emit();
        }
        return snapshot();
    };

    const stop = () => {
        if (!state.running) return snapshot();
        stopRequested = true;
        return snapshot();
    };

    return { start, stop, snapshot, isRunning: () => state.running };
}

/**
 * Passos da rotina diária a partir das funções do controlador da conta (`api`).
 * Cada função de `api` é opcional: o passo sem suporte vira "não se aplica".
 */
export function buildDailySteps(api = {}, options = {}) {
    const has = (fn) => typeof api[fn] === 'function';
    const { routineBuy = true, routineHunt = false, enabled = null } = options;
    // Destino da hunt na rotina: 'stay' (fica onde está), 'suggest' (só sugere), 'best' (vai para a melhor) ou um slug.
    const huntTarget = options.huntTarget || (routineHunt ? 'best' : 'suggest');
    const on = (id) => !enabled || enabled[id] !== false;
    const fixedHunt = !['stay', 'suggest', 'best'].includes(huntTarget) ? String(huntTarget) : null;
    const fixedName = fixedHunt ? (api.huntName?.(fixedHunt) || fixedHunt) : '';
    const all = [
        {
            id: 'conexao',
            label: 'Conectar a conta',
            check: () => (api.isOnline?.() ? { status: 'done', detail: 'Conectada.' } : { status: 'todo', detail: 'Conectando...' }),
            run: async () => ({ ok: Boolean(await api.reconnect?.()), detail: 'Conexão pedida.' }),
            confirm: () => Boolean(api.isOnline?.()),
            confirmTimeoutMs: 25_000,
        },
        {
            id: 'passe',
            label: 'Resgatar o Passe de Batalha',
            check: () => {
                if (!has('passStatus')) return { status: 'skip', detail: 'Sem suporte.' };
                const st = api.passStatus();
                if (st?.locked) return { status: 'skip', detail: 'O Passe abre no nível 10.' };
                return st?.canClaim ? { status: 'todo' } : { status: 'done', detail: 'Já resgatado hoje.' };
            },
            run: async () => ({ ok: Boolean(api.claimPass?.()), detail: 'Resgate enviado.' }),
            confirm: () => !api.passStatus?.()?.canClaim,
        },
        {
            id: 'recompensas',
            label: 'Recolher afiliado e sacrifício',
            check: () => (api.claimsAvailable?.() ? { status: 'todo' } : { status: 'done', detail: 'Nada pendente.' }),
            run: async () => ({ ok: Boolean(api.claimAll?.()), detail: 'Recolhimento enviado.' }),
        },
        {
            id: 'prey',
            label: 'Rolar a cartela grátis do Prey',
            check: () => (api.preyPending?.() ? { status: 'todo' } : { status: 'done', detail: 'Prey do dia já escolhido.' }),
            run: async () => ({ ok: Boolean(api.rollPrey?.()), detail: 'Prey pedido.' }),
            confirm: () => !api.preyPending?.(),
            confirmTimeoutMs: 20_000,
        },
        {
            id: 'chocadeira',
            label: 'Colocar ovos na chocadeira',
            check: () => {
                const st = api.incubatorStatus?.();
                if (!st) return { status: 'skip', detail: 'Sem dados da chocadeira.' };
                if (st.freeSlots <= 0) return { status: 'done', detail: 'Chocadeira cheia.' };
                if (st.eggsInBag?.total <= 0) return { status: 'skip', detail: 'Sem ovo na mochila.' };
                return { status: 'todo' };
            },
            run: async () => ({ ok: Boolean(api.runIncubator?.()), detail: 'Ovo enviado para a chocadeira.' }),
        },
        {
            id: 'compras',
            label: 'Comprar bolas e curas na medida',
            check: () => {
                if (!routineBuy) return { status: 'skip', detail: 'Compras da rotina desligadas.' };
                const lines = api.purchaseLines?.() || [];
                return lines.length ? { status: 'todo', detail: lines.map((l) => `${l.qty} ${l.name}`).join(', ') } : { status: 'done', detail: 'Estoque em dia.' };
            },
            run: async () => {
                const lines = api.purchaseLines?.() || [];
                const sent = api.buy?.(lines) || 0;
                return { ok: sent > 0, detail: lines.map((l) => `${l.qty} ${l.name}`).join(', ') };
            },
        },
        fixedHunt ? {
            id: 'hunt',
            label: `Ir para ${fixedName}`,
            check: () => (api.currentHunt?.() === fixedHunt ? { status: 'done', detail: `Já está em ${fixedName}.` } : { status: 'todo' }),
            run: async () => ({ ok: Boolean(api.setHunt?.(fixedHunt)), detail: `Indo para ${fixedName}.` }),
        } : {
            id: 'hunt',
            label: huntTarget === 'best' ? 'Ir para a melhor hunt' : 'Sugerir a melhor hunt',
            kind: huntTarget === 'best' ? 'auto' : 'manual',
            check: () => {
                const best = api.bestHunt?.();
                if (!best) return { status: 'skip', detail: 'Sem ranking de hunts ainda.' };
                if (best.current) return { status: 'done', detail: `Já está em ${best.name}.` };
                return { status: 'todo', detail: `Sugestão: ${best.name}.` };
            },
            run: async () => {
                const best = api.bestHunt?.();
                if (!best) return { ok: false, detail: 'Sem ranking.' };
                if (huntTarget !== 'best') return { ok: true, detail: `Sugestão: ${best.name}. Use o botão no Assistente para ir.` };
                return { ok: Boolean(api.setHunt?.(best.slug)), detail: `Indo para ${best.name}.` };
            },
        },
        {
            id: 'voto',
            label: 'Votar no IdleHub (você vota)',
            kind: 'manual',
            check: () => {
                const v = api.voteStatus?.();
                if (!v) return { status: 'skip', detail: 'Status do voto indisponível.' };
                return v.available ? { status: 'todo' } : { status: 'done', detail: v.detail || 'Voto do dia já feito.' };
            },
            run: async () => {
                const ok = Boolean(await api.openVote?.());
                return { ok, detail: ok ? 'Site de votação aberto com o seu nick. Vote por lá; o bot não vota por você.' : 'Não deu para abrir o site de votação.' };
            },
        },
        {
            id: 'discord',
            label: 'Tag IDLE no Discord',
            kind: 'info',
            check: () => ({ status: 'info', detail: 'Use a tag IDLE no Discord do jogo: 5 diamantes na 1ª vez e mais 5 a cada 10 dias seguidos.' }),
        },
    ];
    return all.filter((step) => step.id === 'conexao' || (on(step.id) && !(step.id === 'hunt' && huntTarget === 'stay')));
}

/** Passos que você pode ligar ou desligar no "Iniciar dia" (a conexão sempre roda). */
export const DAILY_STEP_CHOICES = Object.freeze([
    { id: 'passe', label: 'Resgatar o Passe' },
    { id: 'recompensas', label: 'Recompensas (afiliado e sacrifício)' },
    { id: 'prey', label: 'Rolar o Prey' },
    { id: 'chocadeira', label: 'Chocadeira' },
    { id: 'compras', label: 'Comprar bolas e curas' },
    { id: 'voto', label: 'Abrir o site de votação (você vota)' },
    { id: 'discord', label: 'Lembrete da tag IDLE no Discord' },
]);
