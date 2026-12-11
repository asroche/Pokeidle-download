// Atualização pelo git: quando o app roda de um clone do repositório (pasta com .git), ele confere o main
// do GitHub, baixa as mudanças com "git pull --ff-only" e reinicia. Usa o login do git que já está no PC,
// então funciona com repositório privado sem guardar token no app.
//
// Segurança: só avança para frente (fast-forward). Se houver arquivo mudado à mão na pasta, ou o histórico
// divergir, não mexe em nada e explica o motivo.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GIT_BRANCH = 'main';
export const GIT_AUTO_FILE = '.pokebot-git-autoupdate.json';
const DEPS_FILES = new Set(['package.json', 'package-lock.json']);

/** Executa um comando e devolve { ok, stdout, stderr }. Nunca lança. */
export function defaultRun(cmd, args, { cwd, timeoutMs = 60_000 } = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true, shell: process.platform === 'win32' && cmd === 'npm' }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') });
        });
    });
}

export function isGitCheckout(rootDir) {
    return existsSync(join(rootDir, '.git'));
}

/** "Atualizar sozinho" ligado? Padrão: ligado (a pessoa pode desligar no painel de atualização). */
export function isGitAutoUpdateEnabled(rootDir) {
    try {
        return JSON.parse(readFileSync(join(rootDir, GIT_AUTO_FILE), 'utf8'))?.enabled !== false;
    } catch {
        return true;
    }
}

export function setGitAutoUpdateEnabled(rootDir, enabled) {
    writeFileSync(join(rootDir, GIT_AUTO_FILE), JSON.stringify({ enabled: Boolean(enabled), at: Date.now() }), 'utf8');
    return Boolean(enabled);
}

const firstLine = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';

/**
 * Confere se o main do GitHub tem mudanças que ainda não estão aqui.
 * @returns {Promise<{ ok: boolean, behind: number, ahead: number, dirty: boolean, head: string, remote: string, lastMessage: string, error?: string }>}
 */
export async function checkGitUpdate({ rootDir, run = defaultRun, branch = GIT_BRANCH, timeoutMs = 45_000 } = {}) {
    const git = (args, t) => run('git', args, { cwd: rootDir, timeoutMs: t || timeoutMs });
    const fetched = await git(['fetch', '--quiet', 'origin', branch]);
    if (!fetched.ok) return { ok: false, behind: 0, ahead: 0, dirty: false, head: '', remote: '', lastMessage: '', error: `Não consegui falar com o GitHub: ${firstLine(fetched.stderr)}` };
    const counts = await git(['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`]);
    const [ahead, behind] = firstLine(counts.stdout).split(/\s+/).map((n) => Number(n) || 0);
    const head = firstLine((await git(['rev-parse', 'HEAD'])).stdout);
    const remote = firstLine((await git(['rev-parse', `origin/${branch}`])).stdout);
    const lastMessage = behind > 0 ? firstLine((await git(['log', '-1', '--format=%s', `origin/${branch}`])).stdout) : '';
    const dirty = Boolean(firstLine((await git(['status', '--porcelain', '--untracked-files=no'])).stdout));
    return { ok: counts.ok, behind: behind || 0, ahead: ahead || 0, dirty, head, remote, lastMessage };
}

/**
 * Aplica as mudanças do main (só fast-forward) e instala dependências se o package.json mudou.
 * @returns {Promise<{ ok: boolean, from: string, to: string, depsChanged: boolean, error?: string }>}
 */
export async function applyGitUpdate({ rootDir, run = defaultRun, branch = GIT_BRANCH } = {}) {
    const git = (args, t = 120_000) => run('git', args, { cwd: rootDir, timeoutMs: t });
    const st = await checkGitUpdate({ rootDir, run, branch });
    if (!st.ok) return { ok: false, from: st.head, to: st.head, depsChanged: false, error: st.error || 'Falha ao conferir o GitHub.' };
    if (st.behind === 0) return { ok: true, from: st.head, to: st.head, depsChanged: false, upToDate: true };
    if (st.dirty) return { ok: false, from: st.head, to: st.head, depsChanged: false, error: 'Há arquivos do app mudados nesta pasta. Para não apagar nada, a atualização não foi aplicada.' };
    if (st.ahead > 0) return { ok: false, from: st.head, to: st.head, depsChanged: false, error: 'Esta pasta tem mudanças próprias que não estão no GitHub. Atualize pelo git manualmente.' };
    const pulled = await git(['merge', '--ff-only', `origin/${branch}`]);
    if (!pulled.ok) return { ok: false, from: st.head, to: st.head, depsChanged: false, error: `O git não conseguiu aplicar: ${firstLine(pulled.stderr)}` };
    const to = firstLine((await git(['rev-parse', 'HEAD'])).stdout) || st.remote;
    const changed = (await git(['diff', '--name-only', st.head, to])).stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const depsChanged = changed.some((f) => DEPS_FILES.has(f));
    if (depsChanged) {
        const npm = await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: rootDir, timeoutMs: 10 * 60_000 });
        if (!npm.ok) return { ok: false, from: st.head, to, depsChanged, error: `Código atualizado, mas o "npm install" falhou: ${firstLine(npm.stderr)}` };
    }
    return { ok: true, from: st.head, to, depsChanged, changed: changed.length };
}
