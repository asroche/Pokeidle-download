// Controle manual por conta: quando você assume uma janela, o bot daquela conta para de mandar comandos ao jogo.
//
// Cada conta tem a própria trava (uma instância por controlador), então assumir a Conta 2 não mexe nas outras.
// Com a trava ligada, só passam:
//  - consultas que não mudam nada no jogo (ping, info, listas, médias do mercado);
//  - comandos que você mesmo mandou pelo Hub (botões), dentro de `asUser()`.
// Tudo que o bot faria sozinho (restock, troca de hunt, captura, resgates, mercado) fica bloqueado até você
// devolver a conta, ou até passar o tempo sem mexer na janela, se a detecção automática estiver ligada.

const READ_ONLY_TYPES = new Set([
    'ping', 'hello', 'cliente.economia', 'wiki.economia', 'market.item', 'market.itens', 'market.medias',
    'market.historicoGlobal', 'market.listar', 'market.cotarLote', 'leilao.listar', 'leilao.lote', 'prey.regioes',
    'chat.verPokemon', 'csv.pedir', 'p', 'i',
]);
const READ_ONLY_SUFFIX = /\.(info|pedir|listar|regioes)$/;

/** Diz se um comando só consulta o jogo (não muda nada na conta). */
export function isReadOnlyFrame(frame) {
    const t = typeof frame?.t === 'string' ? frame.t : '';
    if (!t) return false;
    return READ_ONLY_TYPES.has(t) || READ_ONLY_SUFFIX.test(t);
}

export const DEFAULT_IDLE_MS = 3 * 60_000;
const MAX_HOLD_MS = 12 * 60 * 60_000;

/**
 * @param {object} [opts]
 * @param {() => number} [opts.now]
 * @param {number} [opts.idleMs] Tempo sem mexer na janela até o bot voltar (só na trava automática).
 */
export function createManualHold({ now = Date.now, idleMs = DEFAULT_IDLE_MS } = {}) {
    let idle = Math.max(30_000, Number(idleMs) || DEFAULT_IDLE_MS);
    // sticky: você clicou em "Assumir" e só volta quando clicar em "Devolver" (ou no prazo que escolheu).
    let sticky = false;
    let until = 0;
    let reason = '';
    let since = 0;
    let lastInputAt = 0;
    let userDepth = 0;
    let blocked = 0;
    let lastBlockedType = '';

    const isActive = () => {
        const t = now();
        if (sticky) {
            if (until > 0 && t >= until) {
                sticky = false;
                until = 0;
                return false;
            }
            return true;
        }
        return until > t;
    };

    const take = ({ minutes = 0, why = 'Você assumiu esta conta.' } = {}) => {
        const t = now();
        const mins = Math.max(0, Number(minutes) || 0);
        sticky = true;
        until = mins > 0 ? t + Math.min(MAX_HOLD_MS, mins * 60_000) : 0;
        reason = String(why);
        since = since && isActive() ? since : t;
        return snapshot();
    };

    const release = () => {
        sticky = false;
        until = 0;
        reason = '';
        since = 0;
        return snapshot();
    };

    /** Clique ou tecla seu dentro da janela do jogo: liga (ou estende) a trava automática. */
    const noteUserInput = ({ auto = true } = {}) => {
        const t = now();
        lastInputAt = t;
        if (!auto || sticky) return snapshot();
        if (!(until > t)) {
            since = t;
            reason = 'Você está jogando nesta janela.';
        }
        until = t + idle;
        return snapshot();
    };

    const setIdleMs = (ms) => {
        idle = Math.max(30_000, Number(ms) || DEFAULT_IDLE_MS);
    };

    /**
     * Roda `fn` como ação sua: os comandos que ela mandar na hora (síncronos) passam mesmo com a trava ligada.
     * Não abre janela de tempo: um comando do bot que sair logo depois do seu clique continua bloqueado.
     */
    const asUser = (fn) => {
        userDepth += 1;
        try {
            return fn();
        } finally {
            userDepth -= 1;
        }
    };

    /** Decide se um comando pode sair agora. */
    const allows = (frame) => {
        if (!isActive()) return true;
        if (isReadOnlyFrame(frame)) return true;
        if (userDepth > 0) return true;
        blocked += 1;
        lastBlockedType = String(frame?.t || '');
        return false;
    };

    const snapshot = () => {
        const t = now();
        const active = isActive();
        return {
            active,
            mode: active ? (sticky ? 'manual' : 'auto') : 'bot',
            reason: active ? reason : '',
            since: active ? since : 0,
            untilMs: active && until > 0 ? until : 0,
            remainingMs: active && until > 0 ? Math.max(0, until - t) : 0,
            lastInputAt,
            idleMs: idle,
            blocked,
            lastBlockedType,
        };
    };

    return { isActive, take, release, noteUserInput, setIdleMs, asUser, allows, snapshot };
}
