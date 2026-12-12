// Router, page chrome, and event wiring.
(function () {
  const S = Store, esc = UI.esc;
  const main = document.getElementById('main');
  let live = false;   // current page wants periodic re-renders
  let dirty = false;  // user has unsaved input on the page
  let busy = false;   // an action is in flight

  function route() {
    const [page, id, sub] = location.hash.replace(/^#\/?/, '').split('/');
    switch (page || '') {
      case '': return Views.overview();
      case 'list': return Views.overview(id);
      case 'building': return Views.buildingPage(id, sub);
      case 'thermostat': return Views.thermostatPage(id);
      case 'schedules': return id ? Views.scheduleEditPage(id, sub) : Views.schedulesPage();
      case 'users': return Views.usersPage();
      case 'setup': case 'hubs': return Views.setupPage();
      case 'activity': return Views.activityPage();
      default: return { title: 'Not found', html: '<div class="empty">Page not found.</div>' };
    }
  }

  function render() {
    const v = route();
    main.innerHTML = v.html;
    live = !!v.live;
    document.title = `${v.title} · ${CONFIG.APP_NAME}`;
    renderNav();
    // Keep the motion popup open across live re-renders while the pointer is still on it.
    const id = pop.dataset.id;
    if (id) showMotion(main.querySelector(`[data-motion="${CSS.escape(id)}"]:hover`));
  }

  // ---------- motion history popup (hover over a motion indicator) ----------
  const pop = document.createElement('div');
  pop.className = 'motion-pop';
  pop.hidden = true;
  document.body.appendChild(pop);

  function showMotion(el) {
    const t = el && S.thermostat(el.dataset.motion);
    if (!t) { pop.hidden = true; pop.dataset.id = ''; return; }
    pop.dataset.id = t.id;
    pop.innerHTML = UI.motionPopup(t);
    pop.hidden = false;
    const r = el.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    pop.style.top = (r.bottom + h + 8 > innerHeight ? r.top - h - 6 : r.bottom + 6) + 'px';
  }
  document.addEventListener('mouseover', ev => {
    const el = ev.target.closest('[data-motion]');
    if (el ? el.dataset.motion !== pop.dataset.id : pop.dataset.id) showMotion(el);
  });
  addEventListener('scroll', () => showMotion(null), true);

  function renderChrome() {
    document.getElementById('app-name').textContent = CONFIG.APP_NAME;
    document.getElementById('demo-banner').hidden = !CONFIG.DEMO_MODE;
    const u = S.currentUser();
    const st = S.state;
    const bizSelect = Perm.isPlatform(u) ? `
      <label class="top-field"><span>Business</span>
        <select class="input" id="biz-select">
          <option value="all"${st.selectedBusinessId === 'all' ? ' selected' : ''}>All businesses</option>
          ${st.businesses.map(b => `<option value="${b.id}"${st.selectedBusinessId === b.id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}
        </select></label>` : `<span class="top-biz">${esc((S.business(u.businessId) || {}).name || '')}</span>`;
    const userBox = CONFIG.DEMO_MODE ? `
      <label class="top-field"><span>Demo: signed in as</span>
        <select class="input" id="user-select">${st.users.map(x =>
          `<option value="${x.id}"${x.id === u.id ? ' selected' : ''}>${esc(x.name)} — ${esc(Perm.ROLES[x.role])}</option>`).join('')}
        </select></label>`
      : `<span class="top-user">${esc(u.name)} <span class="muted">· ${esc(Perm.ROLES[u.role])}</span></span>
         <button class="btn small ghost" id="switch-user" title="Sign in with a different Microsoft account">Switch user</button>
         <button class="btn small ghost" id="sign-out">Sign out</button>`;
    document.getElementById('top-controls').innerHTML = bizSelect + userBox;
  }

  function renderNav() {
    const u = S.currentUser();
    const canAdmin = Perm.isPlatform(u) || S.state.businesses.some(b => Perm.canManageUsers(u, b.id));
    const page = location.hash.replace(/^#\/?/, '').split('/')[0];
    const items = [['', 'Overview'], ['schedules', 'Schedules'], ['activity', 'Activity']];
    if (canAdmin) items.push(['users', 'Users'], ['setup', 'Setup']);
    const active = ['building', 'thermostat', 'list'].includes(page) ? '' : page === 'hubs' ? 'setup' : page;
    document.getElementById('nav').innerHTML = items.map(([k, label]) =>
      `<a href="#/${k}" class="${active === k ? 'active' : ''}">${label}</a>`).join('') +
      (CONFIG.DEMO_MODE ? `<button class="btn small ghost nav-reset" data-action="reset-demo">Reset demo data</button>` : '');
  }

  function isEditing() {
    const a = document.activeElement;
    return a && main.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName);
  }

  function after(r) {
    if (r === 'rerender') render();
    else if (r === 'dirty') dirty = true;
  }

  // Runs a handler that may return a value or a promise; shows any error as a toast.
  function run(fn) {
    let r;
    try { r = fn(); } catch (e) { UI.toast(e.message, true); return; }
    if (!r || typeof r.then !== 'function') return after(r);
    busy = true;
    document.body.classList.add('busy');
    r.then(after, e => UI.toast(e.message, true)).finally(() => {
      busy = false;
      document.body.classList.remove('busy');
    });
  }

  function showFatal(msg) {
    document.getElementById('nav').innerHTML = '';
    // Signed in with the wrong Microsoft account (e.g. the one Windows uses) → let them pick another.
    main.innerHTML = `<div class="empty"><h2>Can't open ${esc(CONFIG.APP_NAME)}</h2><p>${esc(msg)}</p>
      <button class="btn" onclick="location.reload()">Try again</button>
      ${CONFIG.DEMO_MODE ? '' : '<button class="btn primary" id="fatal-switch-user">Sign in as a different user</button>'}</div>`;
    const sw = document.getElementById('fatal-switch-user');
    if (sw) sw.addEventListener('click', () => Auth.switchUser());
  }

  S.subscribe(kind => {
    if (kind === 'tick') {
      if (live && !dirty && !busy && !isEditing()) render();
      return;
    }
    dirty = false;
    renderChrome();
    render();
  });

  document.addEventListener('click', ev => {
    const el = ev.target.closest('[data-action]');
    if (el) {
      ev.preventDefault();
      if (busy) return;
      if (el.dataset.action === 'reset-demo') {
        if (el.dataset.confirm !== 'yes') { el.dataset.confirm = 'yes'; el.textContent = 'Click again to reset'; return; }
        Views.resetDrafts();
        S.actions.resetDemo();
        location.hash = '#/';
        UI.toast('Demo data reset');
        return;
      }
      const h = Views.handlers[el.dataset.action];
      if (h) run(() => h(el, ev));
      return;
    }
    const row = ev.target.closest('tr[data-href]');
    if (row && !ev.target.closest('a, select, input')) location.hash = row.dataset.href;
  });

  main.addEventListener('input', ev => {
    if (!ev.target.dataset.filter) dirty = true;  // a search box isn't unsaved work: keep live updates on
    run(() => Views.onInput(ev.target));
  });

  document.getElementById('top-controls').addEventListener('change', ev => {
    if (ev.target.id === 'biz-select') S.actions.selectBusiness(ev.target.value);
    if (ev.target.id === 'user-select') {
      Views.resetDrafts();
      S.actions.switchUser(ev.target.value);
      location.hash = '#/';
    }
  });
  document.getElementById('top-controls').addEventListener('click', ev => {
    if (ev.target.id === 'sign-out') Auth.signOut();
    if (ev.target.id === 'switch-user') Auth.switchUser();
  });

  window.addEventListener('hashchange', () => {
    dirty = false;
    Views.resetDrafts();
    render();
    window.scrollTo(0, 0);
  });

  main.innerHTML = '<div class="empty">Loading…</div>';
  S.start().then(() => {
    renderChrome();
    render();
  }, e => showFatal(e.message));
})();
