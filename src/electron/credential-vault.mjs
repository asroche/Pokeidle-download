// Cofre local das contas da tela inicial (login e senha do PokeIdle).
//
// - A senha só é gravada criptografada pelo cofre do sistema (Electron safeStorage: DPAPI no Windows,
//   Keychain no macOS, libsecret no Linux). Sem cofre disponível, a senha NÃO é gravada: fica só na memória
//   até fechar o app, e a tela avisa.
// - Nada sai do seu PC: o cofre é lido só pelo processo principal e a senha vai direto para a página
//   oficial do jogo (https://pokeidle.io) da janela daquela conta.
// - No máximo 4 contas (os Termos do jogo permitem até 4 por pessoa).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_ACCOUNTS = 4;
const FILE_NAME = '.pokebot-contas.bin';
const NICK_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Valida uma conta da tela inicial. Devolve { ok, error?, value? } sem nunca devolver a senha no erro. */
export function validateAccountEntry(raw = {}) {
    const slot = Number(raw.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ACCOUNTS) return { ok: false, error: 'Conta inválida (use 1 a 4).' };
    const method = ['senha', 'google', 'discord'].includes(raw.method) ? raw.method : 'senha';
    const mode = raw.mode === 'criar' ? 'criar' : 'entrar';
    const login = String(raw.login || '').trim();
    const password = String(raw.password || '');
    const email = String(raw.email || '').trim();
    const nick = String(raw.nick || '').trim();
    if (method !== 'senha') return { ok: true, value: { slot, mode: 'entrar', method } };
    if (mode === 'criar') {
        if (!NICK_RE.test(nick)) return { ok: false, error: `Conta ${slot}: o nick precisa ter de 3 a 20 letras, números ou _.` };
        if (!EMAIL_RE.test(email)) return { ok: false, error: `Conta ${slot}: e-mail inválido.` };
        // Regras do cadastro do jogo: e-mail com "+" é recusado.
        if (email.includes('+')) return { ok: false, error: `Conta ${slot}: o jogo não aceita e-mail com "+".` };
        if (password.length < 8) return { ok: false, error: `Conta ${slot}: use uma senha com pelo menos 8 caracteres.` };
        return { ok: true, value: { slot, mode, method, nick, email, login: nick, password } };
    }
    if (!login) return { ok: false, error: `Conta ${slot}: digite o e-mail ou o nick.` };
    if (!password) return { ok: false, error: `Conta ${slot}: digite a senha.` };
    return { ok: true, value: { slot, mode, method, login, password } };
}

/**
 * @param {object} opts
 * @param {string} opts.directory Pasta de dados do app.
 * @param {object} opts.safeStorage Electron safeStorage (ou um falso nos testes).
 */
export function createCredentialVault({ directory, safeStorage }) {
    const filePath = join(directory, FILE_NAME);
    const memory = new Map();
    const canEncrypt = () => safeStorage?.isEncryptionAvailable?.() === true
        && !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend?.());

    const readAll = () => {
        if (!canEncrypt() || !existsSync(filePath)) return [];
        try {
            const list = JSON.parse(safeStorage.decryptString(readFileSync(filePath)));
            return Array.isArray(list) ? list.filter((a) => a && Number.isInteger(a.slot)) : [];
        } catch {
            return [];
        }
    };
    const writeAll = (list) => {
        mkdirSync(dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp`;
        writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(list)), { mode: 0o600 });
        renameSync(tmp, filePath);
    };

    return {
        canEncrypt,
        /** Lista sem senha, para mostrar na tela. */
        list() {
            const saved = readAll();
            const bySlot = new Map(saved.map((a) => [a.slot, a]));
            for (const [slot, a] of memory) bySlot.set(slot, a);
            return [...bySlot.values()].sort((a, b) => a.slot - b.slot).map((a) => ({
                slot: a.slot, mode: a.mode, method: a.method, login: a.login || a.nick || '', hasPassword: Boolean(a.password),
                remembered: !memory.has(a.slot) || saved.some((s) => s.slot === a.slot),
            }));
        },
        /** Guarda as contas. `remember=false` deixa só na memória. Devolve { saved, encrypted }. */
        save(entries, { remember = true } = {}) {
            const valid = [];
            for (const e of Array.isArray(entries) ? entries : []) {
                const r = validateAccountEntry(e);
                if (!r.ok) throw new Error(r.error);
                valid.push(r.value);
            }
            const slots = new Set(valid.map((v) => v.slot));
            if (slots.size !== valid.length) throw new Error('Cada conta só pode aparecer uma vez.');
            if (valid.length > MAX_ACCOUNTS) throw new Error(`No máximo ${MAX_ACCOUNTS} contas.`);
            for (const v of valid) memory.set(v.slot, v);
            if (remember && canEncrypt()) {
                const kept = readAll().filter((a) => !slots.has(a.slot));
                writeAll([...kept, ...valid].sort((a, b) => a.slot - b.slot));
                return { saved: valid.length, encrypted: true };
            }
            return { saved: valid.length, encrypted: false };
        },
        /** Dados completos de uma conta (só o processo principal usa). */
        get(slot) {
            const s = Number(slot);
            return memory.get(s) || readAll().find((a) => a.slot === s) || null;
        },
        forget(slot) {
            const s = Number(slot);
            memory.delete(s);
            if (canEncrypt() && existsSync(filePath)) writeAll(readAll().filter((a) => a.slot !== s));
            return true;
        },
        /** Depois do cadastro, a conta passa a ser "entrar" com o nick. */
        markCreated(slot) {
            const s = Number(slot);
            const cur = this.get(s);
            if (!cur || cur.mode !== 'criar') return false;
            const next = { ...cur, mode: 'entrar', login: cur.nick };
            memory.set(s, next);
            if (canEncrypt() && readAll().some((a) => a.slot === s)) {
                writeAll(readAll().map((a) => (a.slot === s ? next : a)));
            }
            return true;
        },
        filePath,
    };
}
