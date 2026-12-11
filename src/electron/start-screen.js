// Tela inicial do Hub: escolha o que usar, quantas contas (1 a 4) e entre ou crie cada conta.
// Roda depois do renderer.js e usa os globais dele (runAccountAction, setViewMode, showToast...).
(() => {
    'use strict';

    const LS_FEATURES = 'nexo.features';
    const LS_COUNT = 'nexo.startCount';
    const LS_SKIP = 'nexo.startSkip';
    const esc = (v) => escapeHtml(String(v ?? ''));
    let info = null;
    let count = 1;
    const createdWatch = new Map(); // conta -> nick esperado

    const readJson = (key, def) => {
        try { return JSON.parse(localStorage.getItem(key)) ?? def; } catch { return def; }
    };

    function enabledFeatures() {
        const saved = readJson(LS_FEATURES, null);
        const plan = (info?.plan?.features || []).filter((f) => f.enabled).map((f) => f.key);
        return Array.isArray(saved) ? saved.filter((k) => plan.includes(k)) : plan;
    }

    function applyFeatures() {
        const on = new Set(enabledFeatures());
        const tab = document.querySelector('.subtab[data-subtab="assistant"]');
        if (tab) tab.hidden = !on.has('assistente');
        const day = $('btnStartDayAll');
        if (day) day.hidden = !on.has('rotina');
    }

    function accountCard(slot, saved) {
        const mode = saved?.mode === 'criar' ? 'criar' : 'entrar';
        const method = saved?.method || 'senha';
        return `
          <fieldset class="ss-acc" data-slot="${slot}">
            <legend>Conta ${slot}</legend>
            <div class="ss-seg" role="radiogroup" aria-label="Conta ${slot}">
              <label><input type="radio" name="ss-mode-${slot}" value="entrar"${mode === 'entrar' ? ' checked' : ''} /> Já tenho conta</label>
              <label><input type="radio" name="ss-mode-${slot}" value="criar"${mode === 'criar' ? ' checked' : ''} /> Criar conta nova</label>
            </div>
            <label class="ss-method">Entrar com
              <select data-f="method">
                <option value="senha"${method === 'senha' ? ' selected' : ''}>E-mail ou nick e senha</option>
                <option value="google"${method === 'google' ? ' selected' : ''}>Google (você entra na janela do jogo)</option>
                <option value="discord"${method === 'discord' ? ' selected' : ''}>Discord (você entra na janela do jogo)</option>
              </select>
            </label>
            <div class="ss-fields ss-entrar">
              <input type="text" data-f="login" autocomplete="off" placeholder="E-mail ou nick" value="${esc(saved?.mode !== 'criar' ? saved?.login : '')}" />
              <input type="password" data-f="password" autocomplete="off" placeholder="${saved?.hasPassword ? 'Senha salva (deixe vazio para manter)' : 'Senha'}" />
            </div>
            <div class="ss-fields ss-criar">
              <input type="text" data-f="nick" autocomplete="off" placeholder="Nick (não dá para trocar depois)" value="${esc(saved?.mode === 'criar' ? saved?.login : '')}" />
              <input type="email" data-f="email" autocomplete="off" placeholder="E-mail (sem +)" />
              <input type="password" data-f="newPassword" autocomplete="off" placeholder="Senha (8+ caracteres)" />
            </div>
            <div class="ss-card-actions">
              <button type="button" class="btn sm primary" data-ss-go="${slot}">${mode === 'criar' ? 'Criar conta' : 'Entrar'}</button>
              <button type="button" class="btn sm" data-ss-cancel="${slot}">Cancelar</button>
              <button type="button" class="btn sm" data-ss-signout="${slot}">Sair desta conta</button>
            </div>
            <p class="ss-status" data-ss-status="${slot}" role="status" aria-live="polite"></p>
          </fieldset>`;
    }

    function syncCards(root) {
        root.querySelectorAll('.ss-acc').forEach((card) => {
            const mode = card.querySelector('input[type=radio]:checked')?.value || 'entrar';
            const method = card.querySelector('[data-f="method"]').value;
            card.querySelectorAll('.ss-seg label').forEach((l) => l.classList.toggle('on', Boolean(l.querySelector('input')?.checked)));
            const goBtn = card.querySelector('[data-ss-go]');
            if (goBtn) goBtn.textContent = mode === 'criar' ? 'Criar conta' : method === 'senha' ? 'Entrar' : 'Abrir para entrar';
            card.querySelector('.ss-method').hidden = mode === 'criar';
            card.querySelector('.ss-entrar').hidden = mode !== 'entrar' || method !== 'senha';
            card.querySelector('.ss-criar').hidden = mode !== 'criar';
        });
    }

    function render() {
        const root = $('startScreenBody');
        if (!root || !info) return;
        const saved = new Map((info.accounts || []).map((a) => [a.slot, a]));
        const on = new Set(enabledFeatures());
        root.innerHTML = `
          <p class="ss-plan">${esc(info.plan?.label || '')}</p>
          <section>
            <h3>O que você quer usar</h3>
            <div class="ss-features">${(info.plan?.features || []).map((f) => `
              <label class="ss-feature${f.enabled ? '' : ' locked'}">
                <input type="checkbox" data-feature="${esc(f.key)}"${on.has(f.key) ? ' checked' : ''}${f.enabled ? '' : ' disabled'} />
                <span><b>${esc(f.label)}</b><small>${esc(f.desc)}</small></span>
              </label>`).join('')}</div>
          </section>
          <section>
            <h3>Quantas contas?</h3>
            <div class="ss-count" role="radiogroup" aria-label="Quantidade de contas">
              ${[1, 2, 3, 4].slice(0, info.plan?.maxAccounts || 4).map((n) => `<button type="button" class="btn${n === count ? ' primary' : ''}" data-count="${n}" aria-pressed="${n === count}">${n}</button>`).join('')}
            </div>
            <p class="ss-note">O jogo permite no máximo 4 contas por pessoa, somando todos os aparelhos. Passar disso bane todas.</p>
          </section>
          <section class="ss-accs">${Array.from({ length: count }, (_, i) => accountCard(i + 1, saved.get(i + 1))).join('')}</section>
          <label class="ss-remember"><input type="checkbox" id="ssRemember"${info.canEncrypt ? ' checked' : ' disabled'} />
            Lembrar as contas neste PC ${info.canEncrypt ? '(senha criptografada pelo sistema, nunca sai do seu PC)' : '(indisponível: sem cofre do sistema, a senha fica só até fechar o app)'}</label>
          <p class="ss-note">Criar conta: o bot preenche nick, e-mail e senha na página oficial. Marcar "Tenho 18 anos e aceito os Termos", passar pela verificação anti-robô e digitar o código que chega no e-mail ficam com você.</p>
          <p class="ss-error" id="ssError" role="alert"></p>
          <div class="ss-actions">
            <button type="button" class="btn" id="ssSkip">Só abrir o Hub</button>
            <button type="button" class="btn primary" id="ssGo">Entrar em todas</button>
          </div>`;
        syncCards(root);
        paintStatuses();
    }

    /** O que um cartão pede (null quando é só manter a senha já salva). */
    function cardEntry(card) {
        const slot = Number(card.dataset.slot);
        const mode = card.querySelector('input[type=radio]:checked')?.value || 'entrar';
        const method = mode === 'criar' ? 'senha' : card.querySelector('[data-f="method"]').value;
        const val = (f) => card.querySelector(`[data-f="${f}"]`)?.value || '';
        if (method !== 'senha') return { slot, mode: 'entrar', method };
        if (mode === 'criar') {
            createdWatch.set(slot, val('nick').trim().toLowerCase());
            return { slot, mode, method, nick: val('nick').trim(), email: val('email').trim(), password: val('newPassword') };
        }
        const login = val('login').trim();
        const password = val('password');
        const saved = (info.accounts || []).find((a) => a.slot === slot);
        if (!password && saved?.hasPassword && saved.login === login) return null; // mantém a senha salva
        return login || password ? { slot, mode, method, login, password } : null;
    }

    function collect(root) {
        const entries = [];
        const toOpen = [];
        root.querySelectorAll('.ss-acc').forEach((card) => {
            toOpen.push(Number(card.dataset.slot));
            const e = cardEntry(card);
            if (e) entries.push(e);
        });
        return { entries, toOpen };
    }

    // ---------------------------------------------------------------- uma conta por vez, com resultado

    const status = new Map(); // conta -> { kind, text, since }
    const nickOf = (slot) => {
        const n = snapshots?.[slot]?.session?.nick || snapshots?.[slot]?.trainer?.nick || '';
        return n && n !== '-' ? n : '';
    };
    function setStatus(slot, kind, text) {
        status.set(slot, { kind, text, since: Date.now() });
        paintStatuses();
    }
    function paintStatuses() {
        document.querySelectorAll('[data-ss-status]').forEach((el) => {
            const slot = Number(el.dataset.ssStatus);
            const st = status.get(slot);
            const nick = nickOf(slot);
            let kind = st?.kind || '';
            let text = st?.text || '';
            if (nick && (!st || st.kind === 'busy' || st.kind === 'ok')) {
                kind = 'ok';
                text = `Conectada como ${nick}.`;
            } else if (!st && !nick) {
                text = webviews.has(slot) ? 'Jogo aberto, sem login ainda.' : '';
            }
            if (el.textContent !== text) el.textContent = text;
            el.dataset.kind = kind;
            const card = el.closest('.ss-acc');
            const signout = card?.querySelector('[data-ss-signout]');
            if (signout) signout.hidden = !nick && !webviews.has(slot);
            const cancel = card?.querySelector('[data-ss-cancel]');
            if (cancel) cancel.hidden = !(st?.kind === 'busy' || st?.kind === 'info') || Boolean(nick);
        });
        // Login que não termina em 3 minutos vira aviso (dá para cancelar e tentar de novo).
        for (const [slot, st] of status) {
            if (st.kind === 'busy' && !nickOf(slot) && Date.now() - st.since > 180_000) {
                status.set(slot, { kind: 'error', text: 'Não conectou em 3 minutos. Confira a janela do jogo ou clique em Cancelar e tente de novo.', since: Date.now() });
            }
        }
    }

    async function goOne(slot) {
        const card = document.querySelector(`.ss-acc[data-slot="${slot}"]`);
        if (!card) return;
        const entry = cardEntry(card);
        if (entry) {
            const res = await window.pokeHub.startSave([entry], $('ssRemember')?.checked);
            if (!res?.ok) {
                setStatus(slot, 'error', res?.error || 'Confira os dados desta conta.');
                return;
            }
        }
        const creating = entry?.mode === 'criar';
        const manual = entry && entry.method !== 'senha';
        setStatus(slot, 'busy', creating
            ? 'Abrindo o cadastro no site e preenchendo. Marque "Tenho 18 anos e aceito os Termos", passe pela verificação e clique em Criar.'
            : manual ? 'Abrindo o jogo: entre com Google/Discord na janela dele.' : 'Entrando no site com seu e-mail e senha...');
        if (!webviews.has(slot)) await runAccountAction(slot, 'game');
        selectAccount(slot);
    }

    async function cancelOne(slot) {
        createdWatch.delete(slot);
        if (webviews.has(slot)) await closeEmbeddedForAccount(slot);
        await sendAction('sign-out', {}, slot);
        setStatus(slot, 'info', 'Cancelado. A vaga está livre para outra conta.');
    }

    async function signOutOne(slot) {
        const nick = nickOf(slot);
        if (!window.confirm(`Sair ${nick ? `da conta ${nick}` : 'desta conta'} na vaga ${slot}? O bot para nela e você pode entrar com outra. Lembre: o jogo permite no máximo 4 contas por pessoa.`)) return;
        createdWatch.delete(slot);
        if (webviews.has(slot)) await closeEmbeddedForAccount(slot);
        await sendAction('sign-out', { forgetNick: true }, slot);
        setStatus(slot, 'info', 'Saiu. Digite outra conta e clique em Entrar.');
    }

    /** Resposta da página do jogo (login/cadastro). */
    function onResult(slot, data) {
        if (!data) return;
        if (data.stage === 'code') setStatus(slot, 'info', data.message || 'Falta o código do e-mail.');
        else if (data.ok) setStatus(slot, 'busy', data.mode === 'signup' ? 'Conta criada! Conectando...' : 'Login feito! Conectando...');
        else setStatus(slot, 'error', `Não deu certo: ${data.message || 'confira os dados.'}`);
        if (!data.ok && data.mode === 'login') showToast({ kind: 'error', title: `Conta ${slot}`, text: data.message || 'Login não deu certo.', account: slot });
    }

    async function go(root) {
        const err = $('ssError');
        const { entries, toOpen } = collect(root);
        const features = [...root.querySelectorAll('[data-feature]:checked')].map((el) => el.dataset.feature);
        localStorage.setItem(LS_FEATURES, JSON.stringify(features));
        localStorage.setItem(LS_COUNT, String(count));
        if (entries.length) {
            const res = await window.pokeHub.startSave(entries, $('ssRemember')?.checked);
            if (!res?.ok) {
                if (err) err.textContent = res?.error || 'Confira os dados das contas.';
                return;
            }
        }
        close();
        applyFeatures();
        setViewMode(toOpen.length > 1 ? 'grid' : 'split');
        for (const acc of toOpen) {
            if (!webviews.has(acc)) await runAccountAction(acc, 'game');
        }
        if (toOpen.length) selectAccount(toOpen[0]);
    }

    function open() {
        const el = $('startScreen');
        if (!el) return;
        el.classList.remove('hidden');
        render();
        el.querySelector('#ssGo')?.focus();
    }
    function close() {
        $('startScreen')?.classList.add('hidden');
    }

    function watchCreated() {
        for (const [slot, nick] of createdWatch) {
            const got = String(snapshots?.[slot]?.trainer?.nick || '').toLowerCase();
            if (got && got === nick) {
                createdWatch.delete(slot);
                void window.pokeHub.startCreated(slot);
                showToast({ kind: 'info', title: `Conta ${slot}`, text: 'Conta criada e conectada. Veja o Guia de início na aba Assistente.', account: slot });
            }
        }
    }

    async function init() {
        try {
            info = await window.pokeHub.startGet();
        } catch {
            info = null;
        }
        if (!info) return;
        count = Math.min(4, Math.max(1, Number(localStorage.getItem(LS_COUNT)) || (info.accounts?.length || 1)));
        applyFeatures();
        const el = $('startScreen');
        el?.addEventListener('click', (ev) => {
            const n = ev.target.closest('[data-count]')?.dataset.count;
            const root = $('startScreenBody');
            if (n) {
                count = Number(n);
                render();
                return;
            }
            const one = ev.target.closest('[data-ss-go]');
            if (one) { void goOne(Number(one.dataset.ssGo)); return; }
            const cancel = ev.target.closest('[data-ss-cancel]');
            if (cancel) { void cancelOne(Number(cancel.dataset.ssCancel)); return; }
            const so = ev.target.closest('[data-ss-signout]');
            if (so) { void signOutOne(Number(so.dataset.ssSignout)); return; }
            if (ev.target.closest('#ssGo')) void go(root);
            if (ev.target.closest('#ssSkip') || ev.target.closest('#ssClose')) {
                close();
                applyFeatures();
            }
        });
        el?.addEventListener('change', () => syncCards($('startScreenBody')));
        $('btnStartScreen')?.addEventListener('click', open);
        $('ssDontShow')?.addEventListener('change', (ev) => localStorage.setItem(LS_SKIP, ev.target.checked ? '1' : '0'));
        if ($('ssDontShow')) $('ssDontShow').checked = localStorage.getItem(LS_SKIP) === '1';
        if (localStorage.getItem(LS_SKIP) !== '1') open();
        setInterval(watchCreated, 3_000);
        setInterval(paintStatuses, 1_000);
    }

    window.nexoStartScreen = { onResult, signOut: signOutOne, open: () => open() };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void init(), { once: true });
    else void init();
})();
