// Aba "Assistente" do Hub e botão "Iniciar dia".
// Roda depois do renderer.js e usa os globais dele (snapshots, activeAccount, sendAction...).
(() => {
    'use strict';

    const CAT_LABEL = { alerta: 'Atenção', diario: 'Diário', hunt: 'Hunt', time: 'Time', compras: 'Compras', xp: 'XP e progresso' };
    const STEP_ICON = {
        pending: '○', running: '◐', done: '✓', skipped: '–', 'waiting-user': '☞', failed: '✕', paused: '⏸', info: 'ℹ',
    };
    const STEP_LABEL = {
        pending: 'na fila', running: 'fazendo', done: 'feito', skipped: 'pulado', 'waiting-user': 'sua vez', failed: 'falhou', paused: 'pausado', info: 'dica',
    };
    // Ações das recomendações que o Hub chama por outro nome.
    const ACTION_ALIAS = { pass: 'claim-pass', prey: 'roll-prey', restock: 'restock-now' };

    let lastHtmlKey = '';
    let renderTimer = null;

    const esc = (v) => escapeHtml(String(v ?? ''));
    const assistantOf = (acc) => snapshots?.[acc]?.assistant || null;
    const panelVisible = () => {
        const el = $('tab-assistant');
        return Boolean(el && !el.classList.contains('hidden'));
    };

    function manualChip(manual) {
        if (!manual?.active) return '<span class="as-chip bot">Bot no controle</span>';
        const left = manual.remainingMs > 0 ? ` · volta em ${Math.ceil(manual.remainingMs / 60_000)} min` : '';
        return `<span class="as-chip manual">${manual.mode === 'auto' ? 'Você está jogando' : 'Você no controle'}${left}</span>`;
    }

    function routineHtml(routine) {
        if (!routine || !Array.isArray(routine.steps) || routine.steps.length === 0) {
            return '<p class="as-muted">Clique em <b>Iniciar dia</b> para o bot conferir e fazer, nesta conta, o passe, o prey, as recompensas, a chocadeira e as compras, e abrir o site de votação para você votar.</p>';
        }
        const rows = routine.steps.map((s) => `
            <li class="as-step ${esc(s.status)}">
              <span class="as-step-ico" aria-hidden="true">${STEP_ICON[s.status] || '○'}</span>
              <span class="as-step-txt"><b>${esc(s.label)}</b>${s.detail ? `<small>${esc(s.detail)}</small>` : ''}</span>
              <span class="as-step-st">${esc(STEP_LABEL[s.status] || s.status)}</span>
            </li>`).join('');
        return `<ul class="as-steps">${rows}</ul>${routine.result ? `<p class="as-result">${esc(routine.result)}</p>` : ''}`;
    }

    function actionButton(action, recId) {
        if (!action?.name) return '';
        return `<button type="button" class="btn sm teal as-act" data-as-action="${esc(action.name)}" data-as-rec="${esc(recId)}">${esc(action.label || 'Fazer')}</button>`;
    }

    function recsHtml(advice) {
        const items = Array.isArray(advice?.items) ? advice.items : [];
        if (!items.length) return '<p class="as-muted">Sem dicas no momento. Conecte a conta para o Assistente ler o jogo.</p>';
        return `<ul class="as-recs">${items.map((r) => `
            <li class="as-rec prio-${Number(r.prio) || 3}">
              <div class="as-rec-head">
                <span class="as-cat">${esc(CAT_LABEL[r.cat] || r.cat)}</span>
                <b>${esc(r.title)}</b>
              </div>
              <p>${esc(r.detail)}</p>
              ${actionButton(r.action, r.id)}
            </li>`).join('')}</ul>`;
    }

    function onboardingHtml(plan) {
        if (!plan) return '';
        const alt = (plan.alternatives || []).map((s) => `${esc(s.name)} (${s.score})`).join(' · ');
        return `
          <section class="card as-card as-onboarding">
            <h3>Guia de início desta conta</h3>
            <p class="as-muted">Ranking dos iniciais hoje: ${alt}</p>
            <ol class="as-plan">${(plan.steps || []).map((s) => `
              <li class="${s.done ? 'done' : ''}">
                <b>${s.done ? '✓ ' : ''}${esc(s.title)}</b>
                <small>${esc(s.detail)}</small>
                ${s.done ? '' : actionButton(s.action, `onb-${s.id}`)}
              </li>`).join('')}</ol>
          </section>`;
    }

    const DAILY_CHOICES = [
        ['passe', 'Resgatar o Passe'],
        ['recompensas', 'Recompensas (afiliado e sacrifício)'],
        ['prey', 'Rolar o Prey'],
        ['chocadeira', 'Chocadeira'],
        ['compras', 'Comprar bolas e curas (acima da reserva de gold)'],
        ['voto', 'Abrir o site de votação (você vota)'],
        ['discord', 'Lembrete da tag IDLE no Discord'],
    ];
    const LS_DAILY = 'nexo.dailyPlan';
    const RUNNING = ['connected', 'bridge', 'connecting', 'standby'];

    function huntHtml(acc, snap, hunt) {
        if (!hunt) return '';
        const opts = hunt.options || [];
        const sel = hunt.lock || (hunt.auto ? '__auto' : hunt.current || '');
        const known = opts.some((o) => o.slug === sel);
        const state = hunt.lock
            ? `<span class="as-lock">Travada por você em <b>${esc(hunt.lockName)}</b>: o bot não troca sozinho.</span> <button type="button" class="btn sm" data-as-cmd="hunt-unlock">Liberar</button>`
            : hunt.auto ? '<span>O bot escolhe a melhor hunt sozinho.</span>'
            : `<span>Caçando em <b>${esc(hunt.currentName || 'nenhuma')}</b>. Escolha uma hunt para travar nela.</span>`;
        const running = RUNNING.includes(snap.status);
        const mv = hunt.move;
        let moveHtml = '';
        if (mv && mv.active) {
            const eta = mv.etaMs > 0 ? ` (${Math.ceil(mv.etaMs / 1000)}s)` : '';
            moveHtml = `<div class="as-move"><b>Indo para ${esc(mv.name)}${mv.force ? ' (forçado)' : ''}:</b> ${esc(mv.label)}${eta}
              ${mv.force ? '' : `<button type="button" class="btn sm primary" data-as-force="${esc(mv.slug)}" title="Sai da luta pelo Centro assim que o jogo deixar, cura e vai">Forçar agora</button>`}
              <button type="button" class="btn sm" data-as-cmd="hunt-move-cancel">Cancelar</button></div>`;
        } else if (mv && mv.phase === 'done') {
            moveHtml = `<div class="as-move done">Chegou em <b>${esc(mv.name)}</b>.</div>`;
        } else if (mv && mv.phase === 'failed') {
            moveHtml = `<div class="as-move failed">${esc(mv.note)} <button type="button" class="btn sm primary" data-as-force="${esc(mv.slug)}">Forçar agora</button></div>`;
        }
        return `
          <section class="card as-card as-hunt">
            <div class="as-hunt-row">
              <label class="as-hunt-pick">Caçar em
                <select data-as-hunt>
                  ${!known && sel && sel !== '__auto' ? `<option value="${esc(sel)}" selected>${esc(hunt.lockName || hunt.currentName || sel)}</option>` : ''}
                  ${!sel ? '<option value="" selected disabled>Escolha a hunt</option>' : ''}
                  <option value="__auto"${sel === '__auto' ? ' selected' : ''}>O bot escolhe a melhor</option>
                  ${opts.map((o) => `<option value="${esc(o.slug)}"${o.slug === sel ? ' selected' : ''}>Nv ${esc(o.level)} · ${esc(o.name)}${o.area === 'outland' ? ' (Outland)' : ''}</option>`).join('')}
                </select>
              </label>
              <button type="button" class="btn ${running ? '' : 'primary'}" data-as-farm="${running ? 'pause' : 'start'}">${running ? 'Pausar bot' : 'Ligar bot'}</button>
            </div>
            <p class="as-hunt-state">${state}</p>
            ${moveHtml}
          </section>`;
    }

    // ------------------------------------------------------------------ Montar equipe
    let TEAM_MAX = 5; // vagas do time; vem do PC junto com a caixa
    // Promessa com prazo: nada no "Montar equipe" fica esperando para sempre.
    const withTimeout = (p, ms) => Promise.race([Promise.resolve(p), new Promise((_, rej) => setTimeout(() => rej(new Error('tempo')), ms))]);
    const team = { acc: null, box: [], fit: {}, hunt: null, draft: [], sel: 0, sort: 'fit', q: '' };

    function teamCardHtml(acc, as) {
        const list = as?.vision?.team || [];
        if (!as?.vision?.ready) return '';
        return `
          <section class="card as-card as-team">
            <div class="as-team-head"><h3>Equipe</h3><button type="button" class="btn sm primary" data-team-open="${acc}">Montar equipe</button></div>
            <div class="as-team-row">${list.length ? list.map((p, i) => `<span class="as-team-chip${p.active ? ' on' : ''}" title="${p.active ? 'Lutando agora' : `Vaga ${i + 1}`}">${esc(p.name)} <b>nv ${esc(p.level)}</b>${p.hpPct != null ? ` <small>${esc(p.hpPct)}%</small>` : ''}</span>`).join('') : '<span class="as-muted">Sem equipe ainda.</span>'}</div>
          </section>`;
    }

    async function openTeamDialog(acc) {
        let dlg = $('teamDialog');
        if (!dlg) {
            dlg = document.createElement('dialog');
            dlg.id = 'teamDialog';
            dlg.className = 'decisions-dialog team-dialog';
            document.body.append(dlg);
            dlg.addEventListener('click', onTeamClick);
            dlg.addEventListener('input', (ev) => {
                if (ev.target.matches('[data-team-q]')) { team.q = ev.target.value; drawTeamBox(); }
            });
            dlg.addEventListener('change', (ev) => {
                if (ev.target.matches('[data-team-sort]')) { team.sort = ev.target.value; drawTeamBox(); }
            });
        }
        team.acc = acc;
        team.sel = 0;
        dlg.innerHTML = '<p class="as-muted">Carregando seus Pokémon…</p>';
        if (!dlg.open) { if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', ''); }
        const res = await withTimeout(window.pokeHub.getPokemonBox?.(acc), 15000).catch((err) => ({ ok: false, error: err?.message === 'tempo' ? 'O PC demorou para ler seus Pokémon. Feche e abra de novo.' : null }));
        if (!res?.ok) {
            dlg.innerHTML = `<header class="dec-head"><h2>Montar equipe</h2><button type="button" class="btn sm" data-team-close>Fechar</button></header><p>${esc(res?.error || 'A conta precisa estar conectada.')}</p>`;
            return;
        }
        team.box = res.pokemons || [];
        TEAM_MAX = Number(res.teamMax) || 5;
        team.fit = res.fit?.byId || {};
        team.hunt = res.fit?.hunt || null;
        team.draft = Array.from({ length: TEAM_MAX }, (_, i) => {
            const p = team.box.find((x) => x.slot === i);
            return p ? String(p.id) : null;
        });
        const nick = snapshots?.[acc]?.trainer?.nick;
        dlg.innerHTML = `
          <header class="dec-head"><h2>Montar equipe${nick && nick !== '-' ? ` · ${esc(nick)}` : ''}</h2><button type="button" class="btn sm" data-team-close>Fechar</button></header>
          <p class="as-muted">Clique numa vaga e depois num Pokémon da lista. A vaga 1 luta primeiro.${team.hunt ? ` O número em <b>golpes</b> é quanto cada um precisa para derrubar os selvagens de <b>${esc(team.hunt)}</b>: menos golpes = mata mais rápido = mais XP.` : ''}</p>
          <div class="team-slots" data-team-slots></div>
          <div class="team-tools">
            <input type="search" placeholder="Procurar pelo nome" data-team-q value="${esc(team.q)}" />
            <select data-team-sort>
              <option value="fit"${team.sort === 'fit' ? ' selected' : ''}>Melhor para esta hunt</option>
              <option value="level"${team.sort === 'level' ? ' selected' : ''}>Maior nível</option>
            </select>
            ${team.hunt ? '<button type="button" class="btn sm" data-team-suggest>Sugerir a melhor equipe</button>' : ''}
          </div>
          <div class="team-box" data-team-box></div>
          <div class="team-foot"><span class="as-muted" data-team-status></span><button type="button" class="btn" data-team-reset>Desfazer</button><button type="button" class="btn primary" data-team-apply>Aplicar no jogo</button></div>`;
        drawTeamSlots();
        drawTeamBox();
    }

    const boxById = (id) => team.box.find((p) => String(p.id) === String(id));
    const golpesTxt = (id) => {
        const g = team.fit[String(id)];
        return g ? `${g <= 1.05 ? '1 golpe' : `~${String(g).replace('.', ',')} golpes`}` : '';
    };

    function drawTeamSlots() {
        const el = document.querySelector('[data-team-slots]');
        if (!el) return;
        const firstEmpty = team.draft.findIndex((x) => x == null);
        el.innerHTML = team.draft.map((id, i) => {
            const p = id ? boxById(id) : null;
            const orig = team.box.find((x) => x.slot === i);
            const changed = String(orig?.id ?? '') !== String(id ?? '');
            if (!p) {
                if (i !== firstEmpty) return '';
                return `<button type="button" class="team-slot empty${team.sel === i ? ' sel' : ''}" data-team-slot="${i}"><span class="n">${i + 1}</span>vaga livre</button>`;
            }
            return `<button type="button" class="team-slot${team.sel === i ? ' sel' : ''}${changed ? ' changed' : ''}" data-team-slot="${i}"><span class="n">${i + 1}</span><b>${esc(p.n)}${p.s ? ' ✨' : ''}</b><small>nv ${esc(p.l)}${golpesTxt(p.id) ? ` · ${golpesTxt(p.id)}` : ''}</small></button>`;
        }).join('');
        const pending = team.draft.some((id, i) => String(team.box.find((x) => x.slot === i)?.id ?? '') !== String(id ?? ''));
        const st = document.querySelector('[data-team-status]');
        if (st) st.textContent = pending ? 'Mudanças ainda não aplicadas.' : '';
    }

    function drawTeamBox() {
        const el = document.querySelector('[data-team-box]');
        if (!el) return;
        const q = team.q.trim().toLowerCase();
        const inDraft = new Set(team.draft.filter(Boolean));
        const list = team.box.filter((p) => !q || p.n.toLowerCase().includes(q));
        const fit = (p) => team.fit[String(p.id)] ?? 999;
        list.sort(team.sort === 'fit' ? (a, b) => (fit(a) - fit(b)) || (b.l - a.l) : (a, b) => (b.l - a.l) || (fit(a) - fit(b)));
        el.innerHTML = list.slice(0, 120).map((p) => `<button type="button" class="team-pk${inDraft.has(String(p.id)) ? ' in' : ''}" data-team-pk="${esc(p.id)}">
            <b>${esc(p.n)}${p.s ? ' ✨' : ''}</b><small>nv ${esc(p.l)}${golpesTxt(p.id) ? ` · ${golpesTxt(p.id)}` : ''}${inDraft.has(String(p.id)) ? ' · na equipe' : ''}</small></button>`).join('')
            || '<p class="as-muted">Nenhum Pokémon com esse nome.</p>';
    }

    async function onTeamClick(ev) {
        const t = ev.target;
        if (t.closest('[data-team-close]')) { const d = $('teamDialog'); if (typeof d.close === 'function') d.close(); else d.removeAttribute('open'); return; }
        const slot = t.closest('[data-team-slot]');
        if (slot) { team.sel = Number(slot.dataset.teamSlot); drawTeamSlots(); return; }
        const pk = t.closest('[data-team-pk]');
        if (pk) {
            const id = String(pk.dataset.teamPk);
            const i = team.sel;
            const j = team.draft.indexOf(id);
            if (j >= 0 && j !== i) {
                if (team.draft[i] == null) return;
                [team.draft[i], team.draft[j]] = [team.draft[j], team.draft[i]];
            } else if (j < 0) {
                const firstEmpty = team.draft.findIndex((x) => x == null);
                const target = team.draft[i] == null && firstEmpty >= 0 ? firstEmpty : i;
                team.draft[target] = id;
                const nextEmpty = team.draft.findIndex((x) => x == null);
                team.sel = team.draft[target] && nextEmpty >= 0 && target === firstEmpty ? nextEmpty : target;
            }
            drawTeamSlots();
            drawTeamBox();
            return;
        }
        if (t.closest('[data-team-suggest]')) {
            const ranked = [...team.box].filter((p) => team.fit[String(p.id)] != null)
                .sort((a, b) => (team.fit[String(a.id)] - team.fit[String(b.id)]) || (b.l - a.l));
            const size = Math.max(1, team.draft.filter(Boolean).length);
            team.draft = Array.from({ length: TEAM_MAX }, (_, i) => (i < size && ranked[i] ? String(ranked[i].id) : null));
            drawTeamSlots();
            drawTeamBox();
            return;
        }
        if (t.closest('[data-team-reset]')) {
            team.draft = Array.from({ length: TEAM_MAX }, (_, i) => { const p = team.box.find((x) => x.slot === i); return p ? String(p.id) : null; });
            drawTeamSlots();
            drawTeamBox();
            return;
        }
        if (t.closest('[data-team-apply]')) {
            const btn = t.closest('[data-team-apply]');
            btn.disabled = true;
            const st = document.querySelector('[data-team-status]');
            const say = (txt) => { if (st) st.textContent = txt; };
            const acc = team.acc;
            const desired = [...team.draft];
            say('Enviando para o jogo…');
            const res = await withTimeout(window.pokeHub.action(acc, 'team-apply', { desired }), 15000).catch(() => null);
            if (!res?.ok) {
                say(res?.error ? `Não deu certo: ${res.error}` : 'Não deu certo: o PC não respondeu. A conta está conectada? Veja a aba Atividade.');
                btn.disabled = false;
                return;
            }
            // Acompanha a troca até o fim: deu certo, o jogo recusou (com o motivo) ou não respondeu. Nunca fica parado.
            const t0 = Date.now();
            let final = null;
            while (Date.now() - t0 < 75000) {
                await new Promise((r) => setTimeout(r, 1000));
                if (typeof window.pokeHub.getTeamStatus !== 'function') { await new Promise((r) => setTimeout(r, 2000)); break; }
                const s2 = await withTimeout(window.pokeHub.getTeamStatus(acc, desired), 8000).catch(() => null);
                const job = s2?.job;
                if (job && job.status !== 'running') { final = job; break; }
                if (!job && s2?.applied) { final = { status: 'ok' }; break; }
                if (job) say(`Trocando no jogo… (${Math.min(job.step, job.total) || 1} de ${Math.max(job.total, 1)})`);
                else if (Date.now() - t0 > 20000) break;
            }
            const again = await withTimeout(window.pokeHub.getPokemonBox?.(acc), 15000).catch(() => null);
            if (again?.ok && team.acc === acc) {
                team.box = again.pokemons;
                team.draft = Array.from({ length: TEAM_MAX }, (_, i) => { const p = team.box.find((x) => x.slot === i); return p ? String(p.id) : null; });
                drawTeamSlots();
                drawTeamBox();
            }
            if (!final && again?.ok && desired.every((id, i) => id == null || String(again.pokemons.find((p) => p.slot === i)?.id ?? '') === id)) final = { status: 'ok' };
            if (!final) say('O jogo não terminou a troca a tempo. Confira a equipe e tente de novo.');
            else if (final.status === 'ok') say(`${final.message || 'Equipe trocada.'} ✓`);
            else say(final.error || 'Não deu certo.');
            btn.disabled = false;
        }
    }

    function dailyPlan() {
        try { return JSON.parse(localStorage.getItem(LS_DAILY)) || {}; } catch { return {}; }
    }

    function openDailyDialog(onlyAcc = null) {
        let dlg = $('dailyDialog');
        if (!dlg) {
            dlg = document.createElement('dialog');
            dlg.id = 'dailyDialog';
            dlg.className = 'decisions-dialog daily-dialog';
            document.body.append(dlg);
        }
        const plan = dailyPlan();
        const steps = plan.steps || {};
        const accs = ACCOUNTS.filter((a) => snapshots?.[a]?.session);
        const chosen = onlyAcc ? [onlyAcc] : (Array.isArray(plan.accounts) ? plan.accounts.filter((a) => accs.includes(a)) : accs);
        const ref = assistantOf(onlyAcc || accs[0] || activeAccount)?.hunt;
        const huntSel = plan.hunt || 'stay';
        const opts = ref?.options || [];
        dlg.innerHTML = `
          <header class="dec-head"><h2>Iniciar dia</h2><button type="button" class="btn sm" data-daily-close>Fechar</button></header>
          <p class="as-muted">Marque o que o bot deve fazer agora. Ele lembra das suas escolhas para a próxima vez.</p>
          <h3>Em quais contas</h3>
          <div class="daily-grid">${accs.length ? accs.map((a) => `<label><input type="checkbox" data-daily-acc="${a}"${chosen.includes(a) ? ' checked' : ''} /> ${esc(snapshots[a]?.trainer?.nick && snapshots[a].trainer.nick !== '-' ? snapshots[a].trainer.nick : `Conta ${a}`)}</label>`).join('') : '<p class="as-muted">Nenhuma conta conectada.</p>'}</div>
          <h3>O que fazer</h3>
          <div class="daily-grid">${DAILY_CHOICES.map(([id, label]) => `<label><input type="checkbox" data-daily-step="${id}"${steps[id] !== false ? ' checked' : ''} /> ${esc(label)}</label>`).join('')}</div>
          <h3>Hunt</h3>
          <select data-daily-hunt>
            <option value="stay"${huntSel === 'stay' ? ' selected' : ''}>Ficar onde está</option>
            <option value="suggest"${huntSel === 'suggest' ? ' selected' : ''}>Só me sugerir a melhor</option>
            <option value="best"${huntSel === 'best' ? ' selected' : ''}>Ir para a melhor hunt</option>
            ${opts.map((o) => `<option value="${esc(o.slug)}"${o.slug === huntSel ? ' selected' : ''}>Ir para: Nv ${esc(o.level)} · ${esc(o.name)}</option>`).join('')}
          </select>
          <div class="ss-actions"><button type="button" class="btn primary" data-daily-go${accs.length ? '' : ' disabled'}>Iniciar</button></div>`;
        if (!dlg.open) {
            if (typeof dlg.showModal === 'function') dlg.showModal();
            else dlg.setAttribute('open', '');
        }
    }

    async function runDailyFromDialog() {
        const dlg = $('dailyDialog');
        if (!dlg) return;
        const steps = {};
        dlg.querySelectorAll('[data-daily-step]').forEach((el) => { steps[el.dataset.dailyStep] = el.checked; });
        const accounts = [...dlg.querySelectorAll('[data-daily-acc]:checked')].map((el) => Number(el.dataset.dailyAcc));
        const hunt = dlg.querySelector('[data-daily-hunt]')?.value || 'stay';
        try { localStorage.setItem(LS_DAILY, JSON.stringify({ steps, hunt, accounts })); } catch { /* sem storage */ }
        if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
        for (const acc of accounts) await sendAction('assistant-daily-start', { steps, hunt }, acc);
        if (accounts.length) {
            showToast({ kind: 'info', title: 'Iniciar dia', text: `Rotina iniciada em ${accounts.length} conta${accounts.length > 1 ? 's' : ''}. Acompanhe na aba Assistente.` });
            render(true);
        }
    }

    const fmt = (n) => Number(n || 0).toLocaleString('pt-BR');
    const itemList = (list) => (list || []).map((i) => `${esc(i.name)} <b>${fmt(i.qty)}</b>`).join(' · ') || '<span class="as-muted">nada</span>';

    function visionHtml(v) {
        if (!v?.ready) return '';
        const t = v.trainer || {};
        const team = (v.team || []).map((p) => `<li${p.active ? ' class="on"' : ''}>${p.shiny ? '✨ ' : ''}${esc(p.name)} <small>nv ${esc(p.level)}${p.hpPct == null ? '' : ` · HP ${esc(p.hpPct)}%`}${p.active ? ' · ativo' : ''}</small></li>`).join('');
        const best = (v.captured?.best || []).map((p) => `${p.shiny ? '✨ ' : ''}${esc(p.name)} nv ${esc(p.level)}`).join(' · ');
        const chat = v.chat || {};
        const notes = [...(chat.pinned || []), ...(chat.notices || [])].slice(-4);
        const msgs = (chat.messages || []).slice(-5);
        return `
          <section class="card as-card as-vision">
            <h3>O que o bot está vendo nesta conta</h3>
            <p>Treinador nv <b>${esc(t.level)}</b> · Gold <b>${fmt(t.gold)}</b>${t.hunt ? ` · Hunt: <b>${esc(t.hunt)}</b>` : ''}${t.atCenter ? ' · no Centro' : ''}${v.pokedex != null ? ` · Pokédex <b>${fmt(v.pokedex)}</b>` : ''}</p>
            <h4>Equipe</h4>
            <ul class="as-team">${team || '<li class="as-muted">sem equipe</li>'}</ul>
            <h4>Capturados</h4>
            <p><b>${fmt(v.captured?.total)}</b> Pokémon${v.captured?.shiny ? ` (${fmt(v.captured.shiny)} shiny)` : ''}${best ? ` · Melhores fora da equipe: ${best}` : ''}</p>
            <h4>Mochila</h4>
            <p>Bolas: ${itemList(v.bag?.balls)}</p>
            <p>Curas: ${itemList(v.bag?.potions)} · Revives: ${itemList(v.bag?.revives)}</p>
            ${(v.bag?.eggs || []).length ? `<p>Ovos: ${itemList(v.bag.eggs)}</p>` : ''}
            ${v.bag?.othersCount ? `<p>Outros (${fmt(v.bag.othersCount)}): ${itemList(v.bag.others)}</p>` : ''}
            <h4>Chat</h4>
            ${notes.length ? `<ul class="as-chat">${notes.map((n) => `<li${n.event ? ' class="ev"' : ''}><small>${n.kind === 'fixada' ? 'Fixada' : 'Aviso'}</small> ${esc(n.text)}</li>`).join('')}</ul>` : '<p class="as-muted">Nenhum aviso do servidor ou mensagem fixada até agora.</p>'}
            ${msgs.length ? `<ul class="as-chat">${msgs.map((m) => `<li><b>${esc(m.author || '?')}:</b> ${esc(m.text)}</li>`).join('')}</ul>` : ''}
          </section>`;
    }

    function render(force = false) {
        if (!panelVisible()) return;
        const root = $('assistantRoot');
        if (!root) return;
        const acc = activeAccount;
        const snap = snapshots?.[acc] || {};
        const as = assistantOf(acc);
        const key = JSON.stringify([
            acc, (as?.advice?.items || []).map((i) => [i.id, i.title, i.detail]), as?.routine, as?.onboarding?.steps?.map((s) => [s.title, s.done]),
            as?.vision, as?.hunt && [as.hunt.lock, as.hunt.auto, as.hunt.current, as.hunt.options?.length, as.hunt.move], as?.manual?.active, as?.manual?.mode, Math.ceil((as?.manual?.remainingMs || 0) / 60_000), snap.status, snap.config?.assistantObjective,
        ]);
        if (!force && key === lastHtmlKey) return;
        // Não redesenha embaixo de quem está mexendo nas preferências.
        if (!force && root.contains(document.activeElement) && document.activeElement.closest('.as-prefs, .as-hunt')) return;
        lastHtmlKey = key;
        const nick = (snap.trainer?.nick && snap.trainer.nick !== '-') ? snap.trainer.nick : `Conta ${acc}`;
        const running = Boolean(as?.routine?.running);
        const manualOn = Boolean(as?.manual?.active);
        root.innerHTML = `
          ${huntHtml(acc, snap, as?.hunt)}
          ${teamCardHtml(acc, as)}
          <section class="card as-card as-head">
            <div class="as-head-row">
              <div>
                <h3>Assistente · ${esc(nick)}</h3>
                <p class="as-summary">${esc(as?.advice?.summary || 'Aguardando dados da conta...')}</p>
              </div>
              ${manualChip(as?.manual)}
            </div>
            <div class="as-buttons">
              <button type="button" class="btn primary" data-as-cmd="${running ? 'assistant-daily-stop' : 'daily-dialog'}">${running ? 'Parar rotina' : 'Iniciar dia nesta conta'}</button>
              ${manualOn
                ? '<button type="button" class="btn" data-as-cmd="manual-release">Devolver ao bot</button>'
                : `<button type="button" class="btn" data-as-cmd="manual-take" title="O bot para de mandar comandos nesta conta até você devolver">Assumir esta conta</button>
                   <button type="button" class="btn sm" data-as-cmd="manual-take-30">Assumir por 30 min</button>`}
              <button type="button" class="btn sm" data-dec-open="${acc}">Por que o bot fez isso?</button>
            </div>
            <p class="as-muted">As outras contas continuam com o bot. Clicar ou digitar dentro do jogo desta conta também pausa o bot aqui, até você ficar ${esc(snap.config?.assistantManualIdleMin || 3)} min sem mexer.</p>
          </section>
          <section class="card as-card">
            <h3>Rotina do dia</h3>
            ${routineHtml(as?.routine)}
          </section>
          ${onboardingHtml(as?.onboarding)}
          <section class="card as-card">
            <h3>O que fazer agora</h3>
            ${recsHtml(as?.advice)}
          </section>
          ${visionHtml(as?.vision)}
          <section class="card as-card as-prefs">
            <h3>Preferências do Assistente</h3>
            <label>Objetivo
              <select data-as-cfg="assistantObjective">
                ${[['xp', 'Mais XP'], ['ouro', 'Mais gold'], ['drop', 'Drop raro (Outland)']].map(([v, l]) => `<option value="${v}"${snap.config?.assistantObjective === v ? ' selected' : ''}>${l}</option>`).join('')}
              </select>
            </label>
            <label>Compras para quantas horas
              <input type="number" min="1" max="48" step="1" data-as-cfg="assistantHorizonHours" value="${esc(snap.config?.assistantHorizonHours ?? 8)}" />
            </label>
            <label class="as-check"><input type="checkbox" data-as-cfg="assistantRoutineBuy"${snap.config?.assistantRoutineBuy !== false ? ' checked' : ''} /> A rotina compra bolas e curas (sempre acima da reserva de gold)</label>
            <label class="as-check"><input type="checkbox" data-as-cfg="assistantRoutineHunt"${snap.config?.assistantRoutineHunt === true ? ' checked' : ''} /> A rotina troca para a melhor hunt sozinha</label>
            <label class="as-check"><input type="checkbox" data-as-cfg="assistantAutoManual"${snap.config?.assistantAutoManual !== false ? ' checked' : ''} /> Pausar o bot quando eu mexer no jogo desta conta</label>
          </section>`;
    }

    async function runRecAction(acc, name, recId) {
        const as = assistantOf(acc);
        const all = [...(as?.advice?.items || []), ...((as?.onboarding?.steps || []).map((s) => ({ id: `onb-${s.id}`, action: s.action })))];
        const rec = all.find((r) => r.id === recId);
        const action = rec?.action;
        if (!action || action.name !== name) return;
        if (action.confirm && !window.confirm(action.confirm)) return;
        if (name === 'start') return runAccountAction(acc, 'start');
        if (name === 'set-hunt') return sendAction('set-hunt', { slug: action.payload?.slug }, acc);
        if (name === 'open-vote') return sendAction('open-vote', {}, acc);
        return sendAction(ACTION_ALIAS[name] || name, action.payload || {}, acc);
    }

    async function startDayAll() {
        const btn = $('btnStartDayAll');
        if (btn) btn.disabled = true;
        try {
            for (const acc of ACCOUNTS) {
                const snap = snapshots?.[acc];
                if (!snap?.session) continue;
                await sendAction('assistant-daily-start', {}, acc);
            }
            showToast({ kind: 'info', title: 'Iniciar dia', text: 'Rotina iniciada nas contas com sessão. Acompanhe na aba Assistente de cada conta.' });
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function wire() {
        const root = $('assistantRoot');
        if (root) {
            root.addEventListener('click', (ev) => {
                const cmd = ev.target.closest('[data-as-cmd]')?.dataset.asCmd;
                const acc = activeAccount;
                const teamOpen = ev.target.closest('[data-team-open]');
                if (teamOpen) { void openTeamDialog(Number(teamOpen.dataset.teamOpen)); return; }
                const force = ev.target.closest('[data-as-force]')?.dataset.asForce;
                if (force) { void sendAction('hunt-go', { slug: force, force: true }, acc).then(() => render(true)); return; }
                const farm = ev.target.closest('[data-as-farm]')?.dataset.asFarm;
                if (farm) { void runAccountAction(acc, farm).then(() => render(true)); return; }
                if (cmd === 'daily-dialog') { openDailyDialog(acc); return; }
                if (cmd === 'manual-take-30') void sendAction('manual-take', { minutes: 30 }, acc).then(() => render(true));
                else if (cmd) void sendAction(cmd, {}, acc).then(() => render(true));
                const act = ev.target.closest('[data-as-action]');
                if (act) void runRecAction(acc, act.dataset.asAction, act.dataset.asRec);
            });
            root.addEventListener('change', (ev) => {
                const hs = ev.target.closest('[data-as-hunt]');
                if (hs) {
                    const v = hs.value;
                    const acc = activeAccount;
                    hs.blur();
                    if (v === '__auto') void sendAction('hunt-auto', {}, acc).then(() => render(true));
                    else if (v) void sendAction('hunt-go', { slug: v, force: false }, acc).then(() => render(true));
                    return;
                }
                const el = ev.target.closest('[data-as-cfg]');
                if (!el) return;
                const key = el.dataset.asCfg;
                const value = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
                void sendAction('set-config', { config: { [key]: value } }, activeAccount).then(() => render(true));
            });
        }
        $('btnStartDayAll')?.addEventListener('click', () => openDailyDialog());
        document.addEventListener('click', (ev) => {
            if (ev.target.closest?.('[data-daily-close]')) {
                const dlg = $('dailyDialog');
                if (typeof dlg?.close === 'function') dlg.close(); else dlg?.removeAttribute('open');
            } else if (ev.target.closest?.('[data-daily-go]')) {
                void runDailyFromDialog();
            }
        });
        document.addEventListener('click', (ev) => {
            if (ev.target.closest('.subtab[data-subtab="assistant"]')) setTimeout(() => render(true), 0);
        });
        renderTimer = setInterval(() => render(false), 1_500);
        void renderTimer;
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire, { once: true });
    else wire();
    window.nexoAssistant = { render, openDailyDialog, startDayAll, openTeamDialog };
})();
