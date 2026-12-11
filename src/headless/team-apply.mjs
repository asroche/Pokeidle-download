// Trocar a equipe (app do celular e "Montar equipe" do PC) sempre com um fim: deu certo, o jogo recusou
// (com o motivo que o jogo mandou) ou o jogo não respondeu no prazo. Nunca fica "aplicando" para sempre.
//
// Manda uma troca por vez e espera o jogo confirmar antes da próxima. Depois de cada passo o plano é refeito
// a partir da equipe real, porque o jogo pode trocar dois Pokémon de lugar num movimento só.
import { planTeamChange, teamMatches } from './app-sheet.mjs';

export const TEAM_STEP_TIMEOUT_MS = 10_000;
export const TEAM_TOTAL_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
const MAX_STEPS = 14;

/** Texto do erro do jogo para gente: frase vira frase; código (ex.: equipe.emBatalha) vira "código X". */
export function describeGameError(raw) {
    const txt = String(raw ?? '').trim();
    if (!txt) return 'O jogo recusou a troca.';
    if (/\s/.test(txt)) return `O jogo recusou a troca: ${txt}`;
    if (/batalha|luta|combate/i.test(txt)) return `O jogo recusou a troca porque o Pokémon está em luta (${txt}). Tente de novo em alguns segundos.`;
    return `O jogo recusou a troca (código ${txt}).`;
}

const slotsOf = (pokemons) => {
    const m = new Map();
    for (const p of Array.isArray(pokemons) ? pokemons : []) if (p && p.id != null && p.slot != null) m.set(String(p.id), Number(p.slot));
    return m;
};
const sameSlots = (a, b) => a.size === b.size && [...a].every(([id, s]) => b.get(id) === s);

/**
 * Cria o aplicador de equipe de uma conta.
 * @param {object} deps
 * @param {() => Array<object>} deps.getPokemons Pokémon do estado atual do jogo (com slot quando na equipe).
 * @param {() => boolean} deps.isOnline Conta conectada ao jogo.
 * @param {(frame: object) => boolean} deps.send Manda um comando ao jogo.
 * @param {() => {seq: number, text: string}} deps.lastGameError Último erro que o jogo mandou (seq sobe a cada erro).
 * @param {(level: string, text: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 */
export function createTeamApplier({
    getPokemons,
    isOnline,
    send,
    lastGameError,
    log = () => {},
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    stepTimeoutMs = TEAM_STEP_TIMEOUT_MS,
    totalTimeoutMs = TEAM_TOTAL_TIMEOUT_MS,
} = {}) {
    let job = null;
    let seq = 0;

    const publicJob = () => (job ? {
        id: job.id,
        status: job.status,
        step: job.step,
        total: job.total,
        error: job.error || null,
        message: job.message || null,
        startedAt: job.startedAt,
        endedAt: job.endedAt || null,
    } : null);

    const finish = (j, status, text) => {
        if (j.status !== 'running') return;
        j.status = status;
        j.endedAt = now();
        if (status === 'ok') j.message = text || 'Equipe trocada.';
        else j.error = text;
        log(status === 'ok' ? 'ok' : 'warn', `Equipe: ${status === 'ok' ? j.message : j.error}`);
    };

    async function run(j) {
        const deadline = j.startedAt + totalTimeoutMs;
        for (let i = 0; i < MAX_STEPS; i++) {
            if (j.status !== 'running') return;
            if (!isOnline()) return finish(j, 'error', 'A conta caiu do jogo no meio da troca. Confira a equipe quando ela voltar.');
            const pokes = getPokemons();
            if (teamMatches(pokes, j.desired)) return finish(j, 'ok', j.step ? 'Equipe trocada.' : 'A equipe já estava assim.');
            const plan = planTeamChange(pokes, j.desired);
            if (!plan.ok) return finish(j, 'error', plan.error);
            if (!plan.moves.length) return finish(j, 'ok', 'Equipe trocada.');
            if (now() > deadline) return finish(j, 'error', 'O jogo demorou demais para trocar a equipe. Confira a equipe e tente de novo.');
            j.total = Math.max(j.total, j.step + plan.moves.length);
            const mv = plan.moves[0];
            const before = slotsOf(pokes);
            const errSeq = lastGameError().seq;
            if (!send({ t: 'team.move', pokemonId: mv.pokemonId, slot: mv.slot })) {
                return finish(j, 'error', 'Não consegui mandar a troca ao jogo (conexão com o jogo caiu?).');
            }
            j.step += 1;
            const stepEnd = Math.min(deadline, now() + stepTimeoutMs);
            let changed = false;
            while (now() < stepEnd) {
                await sleep(POLL_MS);
                if (j.status !== 'running') return;
                const err = lastGameError();
                if (err.seq !== errSeq) return finish(j, 'error', describeGameError(err.text));
                const after = slotsOf(getPokemons());
                if (!sameSlots(before, after)) { changed = true; break; }
            }
            if (!changed) {
                return finish(j, 'error', j.step > 1
                    ? `O jogo fez ${j.step - 1} troca${j.step - 1 > 1 ? 's' : ''} e parou de responder (pode estar em luta). Confira a equipe e tente de novo.`
                    : 'O jogo não respondeu à troca (pode estar em luta ou não aceitar essa mudança). Nada foi trocado.');
            }
        }
        if (teamMatches(getPokemons(), j.desired)) return finish(j, 'ok', 'Equipe trocada.');
        return finish(j, 'error', 'O jogo não deixou a equipe exatamente como você montou. Confira a equipe.');
    }

    /** Começa a troca. Devolve na hora { ok, error?, job }; o resultado final sai em status(). */
    function apply(desired) {
        if (job && job.status === 'running') return { ok: false, error: 'Já estou trocando a equipe. Espere terminar.', job: publicJob() };
        if (!isOnline()) return { ok: false, error: 'A conta não está conectada ao jogo agora. Conecte a conta e tente de novo.' };
        const plan = planTeamChange(getPokemons(), desired);
        if (!plan.ok) return { ok: false, error: plan.error };
        job = { id: ++seq, desired: plan.desired, status: 'running', step: 0, total: plan.moves.length, startedAt: now() };
        const j = job;
        log('info', `Equipe: trocando (${plan.moves.length} mudança${plan.moves.length === 1 ? '' : 's'}).`);
        run(j).catch((err) => finish(j, 'error', `Erro ao trocar a equipe: ${err?.message || err}`));
        return { ok: true, job: publicJob() };
    }

    /** Encerra a troca em andamento (bot fechando). */
    function cancel(reason = 'Troca cancelada.') {
        if (job && job.status === 'running') finish(job, 'error', reason);
    }

    return { apply, status: publicJob, cancel };
}
