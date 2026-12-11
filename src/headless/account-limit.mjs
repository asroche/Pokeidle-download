// Limite de contas dos Termos do PokeIdle (seção 5): até 4 contas por pessoa, somando redes e aparelhos.
// Este módulo é a única fonte do limite. Ele não deixa o programa abrir mais de 4 slots de conta e
// registra os nicks já usados nesta pasta de dados: um 5º nick diferente não é iniciado.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_ACCOUNTS = 4;
export const ACCOUNT_IDS = Object.freeze([1, 2, 3, 4]);
export const NICK_REGISTRY_FILE = '.pokebot-nicks.json';

export class AccountLimitError extends Error {
    constructor(message) {
        super(message);
        this.name = 'AccountLimitError';
        this.code = 'ACCOUNT_LIMIT';
    }
}

/**
 * Valida uma lista de slots de conta. Aceita só inteiros de 1 a 4, sem repetição.
 * Lista vazia ou ausente devolve `fallback`. Qualquer slot fora disso lança AccountLimitError,
 * para que um pedido errado nunca vire uma 5ª conta em silêncio.
 * @param {unknown} list
 * @param {readonly number[]} [fallback]
 * @returns {number[]}
 */
export function sanitizeAccountIds(list, fallback = ACCOUNT_IDS) {
    if (!Array.isArray(list) || list.length === 0) return [...fallback];
    const out = [];
    for (const raw of list) {
        const id = Number(raw);
        if (!Number.isInteger(id) || !ACCOUNT_IDS.includes(id)) {
            throw new AccountLimitError(`Conta ${String(raw)} invalida: so existem as contas 1 a ${MAX_ACCOUNTS}.`);
        }
        if (!out.includes(id)) out.push(id);
    }
    return out;
}

const normNick = (nick) => String(nick || '').trim().toLowerCase();

/** Lê os nicks registrados nesta pasta de dados. */
export function readNickRegistry(dataRoot) {
    const file = join(dataRoot, NICK_REGISTRY_FILE);
    if (!existsSync(file)) return [];
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        const list = Array.isArray(parsed?.nicks) ? parsed.nicks : [];
        return [...new Set(list.map(normNick).filter(Boolean))];
    } catch {
        return [];
    }
}

function writeNickRegistry(dataRoot, nicks) {
    const file = join(dataRoot, NICK_REGISTRY_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ nicks, max: MAX_ACCOUNTS }, null, 2)}\n`);
}

/**
 * Registra o nick de uma conta. Devolve ok=false quando seria o 5º nick diferente:
 * nesse caso a conta não deve ser iniciada.
 * @returns {{ ok: boolean, nicks: string[] }}
 */
export function registerNick(dataRoot, nick) {
    const n = normNick(nick);
    const nicks = readNickRegistry(dataRoot);
    if (!n || nicks.includes(n)) return { ok: true, nicks };
    if (nicks.length >= MAX_ACCOUNTS) return { ok: false, nicks };
    const next = [...nicks, n];
    writeNickRegistry(dataRoot, next);
    return { ok: true, nicks: next };
}

/** Tira um nick do registro (quando você deixa de usar aquela conta neste programa). */
export function forgetNick(dataRoot, nick) {
    const n = normNick(nick);
    const nicks = readNickRegistry(dataRoot).filter((x) => x !== n);
    writeNickRegistry(dataRoot, nicks);
    return nicks;
}
