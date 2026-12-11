// Cena ao vivo de cada conta, janela "Decisões" e Visão simples.
// Roda depois do renderer.js e usa os globais dele (snapshots, webviews, ACCOUNTS, sendAction...).
//
// - Cena ao vivo: quando a conta roda sem o jogo aberto (Headless), a tela dela mostra uma miniatura com o
//   Pokémon ativo, os selvagens do campo e um "golpe" a cada abate. O jogo de verdade continua a um clique.
// - Decisões: explica como o bot está configurado nesta conta, por quê, e o que o Assistente recomenda.
// - Visão simples (padrão): esconde os blocos de detalhe que quase ninguém usa no dia a dia.
(() => {
    'use strict';

    const LS_SIMPLE = 'nexo.simpleView';
    const HABITATS = ['meadow', 'tide', 'embers', 'night'];
    const lastKills = {};
    const esc = (v) => escapeHtml(String(v ?? ''));
    const assistantOf = (acc) => snapshots?.[acc]?.assistant || null;
    const spriteOf = (p) => (p?.dex ? (pokemonSpriteFallbacks(p.dex, Boolean(p.shiny))[0] || '') : '');

    function hpBar(pct) {
        if (pct == null) return '';
        const p = Math.max(0, Math.min(100, Number(pct) || 0));
        const tone = p > 50 ? 'ok' : p > 25 ? 'mid' : 'low';
        return `<span class="ls-hp ${tone}"><i style="width:${p}%"></i></span>`;
    }

    function mon(p, side) {
        if (!p) return '';
        const src = spriteOf(p);
        return `
          <div class="ls-mon ${side}">
            ${src ? `<img class="ls-sprite" alt="" src="${esc(src)}" data-sprite-dex="${esc(p.dex)}" data-sprite-shiny="${p.shiny ? '1' : '0'}" data-sprite-step="0" />` : '<span class="ls-sprite ls-empty">?</span>'}
            <span class="ls-name">${p.shiny ? '✨ ' : ''}${esc(p.name || '?')}${p.level ? ` <small>nv ${esc(p.level)}</small>` : ''}</span>
            ${hpBar(p.hpPct)}
          </div>`;
    }

    function sceneHtml(acc, sc, as) {
        const habitat = HABITATS[(Number(acc) - 1) % HABITATS.length];
        const now = (as?.decisions?.items || []).find((d) => d.id === 'hunt');
        const tip = as?.advice?.summary || '';
        const where = sc.atCenter ? 'No Centro Pokémon' : sc.hunt ? `Caçando em ${sc.hunt}` : 'Parado';
        return `
          <div class="ls-stage" data-habitat="${habitat}">
            <div class="ls-where">${esc(where)}${sc.fromField ? '' : sc.wild.length ? ' <small>(espécies da hunt)</small>' : ''}</div>
            <div class="ls-field">
              ${mon(sc.active, 'mine')}
              <span class="ls-vs" aria-hidden="true">⚔</span>
              <div class="ls-wild">${sc.wild.map((w) => mon(w, 'wild')).join('') || '<span class="ls-muted">Sem selvagens à vista</span>'}</div>
            </div>
            <div class="ls-kills">Abates na sessão: <b>${Number(sc.kills || 0).toLocaleString('pt-BR')}</b></div>
          </div>
          <div class="ls-info">
            ${now?.recommend ? `<p class="ls-rec">${esc(now.recommend)}</p>` : now ? `<p>${esc(now.why)}</p>` : ''}
            ${tip ? `<p class="ls-tip">Dica: ${esc(tip)}</p>` : ''}
            <div class="ls-actions">
              <button type="button" class="btn sm" data-dec-open="${acc}">Por que o bot fez isso?</button>
              <button type="button" class="btn sm primary" data-scene-game="${acc}">Ver o jogo de verdade</button>
            </div>
          </div>`;
    }

    function renderScenes() {
        for (const acc of ACCOUNTS) {
            const ph = $(`wv-ph-${acc}`);
            if (!ph) continue;
            let host = ph.querySelector(':scope > .live-scene');
            const sc = assistantOf(acc)?.scene;
            const show = Boolean(sc && !webviews.has(acc) && snapshots?.[acc]?.session);
            if (!show) {
                if (host) host.hidden = true;
                continue;
            }
            if (!host) {
                host = document.createElement('div');
                host.className = 'live-scene';
                ph.prepend(host);
            }
            host.hidden = false;
            const as = assistantOf(acc);
            const sig = JSON.stringify([sc.active, sc.wild, sc.hunt, sc.atCenter, sc.kills, as?.advice?.summary, (as?.decisions?.items || []).find((d) => d.id === 'hunt')]);
            if (host.dataset.sig !== sig) {
                host.dataset.sig = sig;
                host.innerHTML = sceneHtml(acc, sc, as);
            }
            const k = Number(sc.kills || 0);
            if (lastKills[acc] != null && k > lastKills[acc]) {
                const stage = host.querySelector('.ls-stage');
                stage?.classList.remove('hit');
                void stage?.offsetWidth;
                stage?.classList.add('hit');
            }
            lastKills[acc] = k;
        }
    }

    // ---------------------------------------------------------------- Decisões

    function fmtClock(ts) {
        const d = new Date(Number(ts) || 0);
        return Number.isFinite(d.getTime()) ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
    }

    function decisionsHtml(acc) {
        const snap = snapshots?.[acc] || {};
        const as = assistantOf(acc);
        const nick = (snap.trainer?.nick && snap.trainer.nick !== '-') ? snap.trainer.nick : `Conta ${acc}`;
        const items = as?.decisions?.items || [];
        const stones = as?.stones || [];
        const logs = (Array.isArray(snap.logs) ? snap.logs : []).filter((l) => l && l.kind !== 'debug').slice(-12).reverse();
        return `
          <header class="dec-head">
            <h2>Decisões · ${esc(nick)}</h2>
            <button type="button" class="btn sm" data-dec-close aria-label="Fechar">Fechar</button>
          </header>
          <p class="as-muted">Como o bot está configurado nesta conta, por que cada escolha foi feita e o que eu recomendo no lugar.</p>
          ${items.length ? `<ul class="dec-list">${items.map((d) => `
            <li>
              <div class="dec-top"><span class="dec-topic">${esc(d.topic)}</span><b>${esc(d.current)}</b></div>
              <p>${esc(d.why)}</p>
              ${d.recommend ? `<p class="dec-rec">${esc(d.recommend)}${d.action ? ` <button type="button" class="btn sm teal" data-dec-act="${esc(d.action.name)}" data-dec-slug="${esc(d.action.payload?.slug || '')}" data-acc="${acc}">${esc(d.action.label || 'Aplicar')}</button>` : ''}</p>` : ''}
            </li>`).join('')}</ul>` : '<p class="as-muted">Aguardando os dados da conta.</p>'}
          ${stones.length ? `
            <h3>Pedras de evolução que faltam</h3>
            <ul class="dec-list">${stones.map((n) => `
              <li>
                <div class="dec-top"><span class="dec-topic">${esc(n.stoneName)}</span><b>${esc(n.pokemons.map((p) => `${p.name} → ${p.toName}`).join(', '))}</b></div>
                ${n.spots.length ? `<p>Onde farmar com segurança: ${n.spots.map((s) => `${esc(s.name)} (nv ${esc(s.level)}, ~1 a cada ${s.hoursPerStone < 1 ? `${Math.max(1, Math.round(s.hoursPerStone * 60))} min` : `${s.hoursPerStone.toFixed(1).replace('.', ',')} h`})`).join(' · ')}</p>` : '<p>Nenhuma hunt segura liberada dropa essa pedra agora.</p>'}
                ${n.marketPrice ? `<p>No mercado: ~${Math.round(n.marketPrice).toLocaleString('pt-BR')} gold.</p>` : ''}
              </li>`).join('')}</ul>` : ''}
          <h3>O que o bot fez por último</h3>
          ${logs.length ? `<ul class="dec-log">${logs.map((l) => `<li><time>${esc(fmtClock(l.ts))}</time> ${esc(l.text)}${l.repeat > 1 ? ` <small>×${esc(l.repeat)}</small>` : ''}</li>`).join('')}</ul>` : '<p class="as-muted">Nada registrado ainda.</p>'}`;
    }

    function decisionsDialog() {
        let dlg = $('decisionsDialog');
        if (!dlg) {
            dlg = document.createElement('dialog');
            dlg.id = 'decisionsDialog';
            dlg.className = 'decisions-dialog';
            document.body.append(dlg);
        }
        return dlg;
    }

    function openDecisions(acc) {
        const dlg = decisionsDialog();
        dlg.dataset.acc = String(acc);
        dlg.innerHTML = decisionsHtml(acc);
        if (!dlg.open) {
            if (typeof dlg.showModal === 'function') dlg.showModal();
            else dlg.setAttribute('open', '');
        }
    }

    function closeDecisions() {
        const dlg = $('decisionsDialog');
        if (!dlg) return;
        if (typeof dlg.close === 'function') dlg.close();
        else dlg.removeAttribute('open');
    }

    function refreshOpenDecisions() {
        const dlg = $('decisionsDialog');
        // Não redesenha embaixo do mouse (o clique num botão se perderia).
        if (!dlg?.open || dlg.matches(':hover')) return;
        const html = decisionsHtml(Number(dlg.dataset.acc));
        if (dlg.dataset.sig !== html) {
            dlg.dataset.sig = html;
            dlg.innerHTML = html;
        }
    }

    // ---------------------------------------------------------------- Visão simples

    function simpleOn() {
        try { return localStorage.getItem(LS_SIMPLE) !== '0'; } catch { return true; }
    }

    const SIMPLE_HIDDEN_TABS = ['overview', 'connections', 'lives'];

    function applySimple() {
        document.documentElement.toggleAttribute('data-simple', simpleOn());
        const box = $('optSimpleView');
        if (box) box.checked = simpleOn();
        // Na visão simples o Assistente é a tela principal da conta.
        const active = document.querySelector('.subtab.active')?.dataset.subtab;
        if (simpleOn() && (!active || SIMPLE_HIDDEN_TABS.includes(active)) && typeof setSubtab === 'function') setSubtab('assistant');
    }

    function wireSimpleToggle() {
        const fs = $('hubDisplayOptions');
        if (fs && !$('optSimpleView')) {
            const row = document.createElement('label');
            row.innerHTML = '<input type="checkbox" id="optSimpleView" /> Visão simples (menos informação)';
            fs.prepend(row);
            row.querySelector('input').addEventListener('change', (ev) => {
                try { localStorage.setItem(LS_SIMPLE, ev.target.checked ? '1' : '0'); } catch { /* sem storage */ }
                applySimple();
            });
        }
        applySimple();
    }

    /** Botão "Sair / trocar conta" na barra de cada vaga (para nunca ficar preso num login que deu errado). */
    function addSignOutButtons() {
        for (const acc of ACCOUNTS) {
            const cfg = document.querySelector(`[data-open-settings][data-settings-account="${acc}"]`);
            if (!cfg || cfg.parentElement.querySelector('[data-slot-signout]')) continue;
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn sm';
            b.dataset.slotSignout = String(acc);
            b.textContent = 'Sair / trocar conta';
            b.title = `Para o bot na Conta ${acc}, sai do login e libera a vaga para outra conta`;
            cfg.after(b);
        }
    }

    function wire() {
        wireSimpleToggle();
        addSignOutButtons();
        document.addEventListener('click', (ev) => {
            const open = ev.target.closest?.('[data-dec-open]');
            if (open) {
                openDecisions(Number(open.dataset.decOpen) || activeAccount);
                return;
            }
            if (ev.target.closest?.('[data-dec-close]')) {
                closeDecisions();
                return;
            }
            const act = ev.target.closest?.('[data-dec-act]');
            if (act && act.dataset.decAct === 'set-hunt' && act.dataset.decSlug) {
                void sendAction('set-hunt', { slug: act.dataset.decSlug }, Number(act.dataset.acc));
                return;
            }
            const so = ev.target.closest?.('[data-slot-signout]');
            if (so) {
                void window.nexoStartScreen?.signOut?.(Number(so.dataset.slotSignout));
                return;
            }
            const game = ev.target.closest?.('[data-scene-game]');
            if (game) void runAccountAction(Number(game.dataset.sceneGame), 'game');
        });
        setInterval(() => {
            renderScenes();
            refreshOpenDecisions();
        }, 1_000);
        renderScenes();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire, { once: true });
    else wire();
    window.nexoSimpleView = { renderScenes, openDecisions, closeDecisions };
})();
