(() => {
  const STORAGE_KEY = 'little-save-point-library-v1';
  const API_KEY = 'little-save-point-rawg-key';
  const CLOUD_OWNER_KEY = 'savepoint-cloud-owner-v1';
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  let games = loadGames();
  let activeFilter = 'all';
  let sortMode = 'recent';
  let returnToSearch = false;
  let viewedGame = null;
  let cloudClient = null;
  let cloudChannel = null;
  let cloudUser = null;
  let cloudReady = false;
  let activatingUserId = null;
  let authMode = 'signin';
  let syncTimer;
  let lastCloudError = '';
  let toastTimer;

  function loadGames() {
    try { const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); return Array.isArray(saved) ? saved : []; }
    catch { return []; }
  }
  function persist() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(games));
    if (cloudReady) {
      clearTimeout(syncTimer);
      setCloudStatus('Syncing…');
      syncTimer = setTimeout(syncLibraryToCloud, 450);
    }
  }
  function isCloudConfigured() {
    const config = window.SAVEPOINT_CONFIG || {};
    return Boolean(config.supabaseUrl && config.supabaseAnonKey && window.supabase?.createClient);
  }
  function setCloudStatus(message) {
    $('#sync-status').textContent = message;
    $('#cloud-auth-label').textContent = cloudUser ? 'Sign out' : (isCloudConfigured() ? 'Sign in to sync' : 'Set up sync');
    $('#cloud-auth-button').title = cloudUser ? `Signed in as ${cloudUser.email || 'your account'}` : 'Connect your library to cloud sync';
    $('#sync-status').classList.toggle('connected', Boolean(cloudUser && cloudReady));
  }
  async function syncLibraryToCloud() {
    if (!cloudClient || !cloudUser || !cloudReady) return;
    if (!games.length) { setCloudStatus('Synced'); return; }
    const rows = games.map(game => ({ user_id: cloudUser.id, game_id: String(game.id), data: game, updated_at: new Date().toISOString() }));
    const { error } = await cloudClient.from('game_library').upsert(rows, { onConflict: 'user_id,game_id' });
    if (error) {
      setCloudStatus('Sync paused');
      if (lastCloudError !== error.message) toast(`Cloud sync failed: ${error.message}`);
      lastCloudError = error.message;
      return;
    }
    lastCloudError = '';
    setCloudStatus('Synced');
  }
  async function deleteCloudGame(gameId) {
    if (!cloudReady || !cloudUser) return;
    const { error } = await cloudClient.from('game_library').delete().eq('user_id', cloudUser.id).eq('game_id', String(gameId));
    if (error) { setCloudStatus('Sync paused'); toast(`Cloud delete failed: ${error.message}`); }
  }
  function applyRemoteGameChange(payload) {
    const id = String(payload.new?.game_id || payload.old?.game_id || '');
    if (!id) return;
    if (payload.eventType === 'DELETE') {
      games = games.filter(game => String(game.id) !== id);
      if (viewedGame && String(viewedGame.id) === id) $('#details-modal').close();
    } else if (payload.new?.data) {
      const remoteGame = payload.new.data;
      const index = games.findIndex(game => String(game.id) === id);
      if (index >= 0) games[index] = remoteGame; else games.unshift(remoteGame);
      games.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      if (viewedGame && String(viewedGame.id) === id) openGameDetails(remoteGame);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(games));
    render();
    setCloudStatus('Synced');
  }
  function subscribeToCloudLibrary(user) {
    if (cloudChannel) cloudClient.removeChannel(cloudChannel);
    cloudChannel = cloudClient.channel(`savepoint-library-${user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'game_library', filter: `user_id=eq.${user.id}` }, applyRemoteGameChange)
      .subscribe(status => {
        if (status === 'SUBSCRIBED') setCloudStatus('Synced');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') setCloudStatus('Cloud linked · live sync off');
      });
  }
  async function syncRawgKeyToCloud(key) {
    if (!cloudReady || !cloudUser) return;
    const { error } = await cloudClient.from('app_settings').upsert({
      user_id: cloudUser.id, rawg_api_key: key || null, updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
    if (error) throw error;
  }
  async function activateCloudAccount(user) {
    if (!cloudClient || !user) return;
    if (activatingUserId === user.id) return;
    activatingUserId = user.id;
    try {
    const previousOwner = localStorage.getItem(CLOUD_OWNER_KEY);
    const isDifferentAccount = Boolean(previousOwner && previousOwner !== user.id);
    const localGames = isDifferentAccount ? [] : games;
    const localRawgKey = isDifferentAccount ? '' : (localStorage.getItem(API_KEY) || '');
    cloudUser = user;
    cloudReady = false;
    setCloudStatus('Loading library…');
    const { data, error } = await cloudClient.from('game_library').select('game_id,data').eq('user_id', user.id);
    if (error) { setCloudStatus('Sync unavailable'); toast(`Could not load cloud library: ${error.message}`); return; }
    const cloudGames = (data || []).map(row => row.data).filter(game => game && game.id != null);
    const cloudIds = new Set(cloudGames.map(game => String(game.id)));
    const localOnly = localGames.filter(game => !cloudIds.has(String(game.id)));
    games = [...cloudGames, ...localOnly].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(games));
    localStorage.setItem(CLOUD_OWNER_KEY, user.id);
    cloudReady = true;
    render();
    subscribeToCloudLibrary(user);
    if (localOnly.length) await syncLibraryToCloud();
    const { data: settings, error: settingsError } = await cloudClient.from('app_settings').select('rawg_api_key').eq('user_id', user.id).maybeSingle();
    if (!settingsError) {
      if (settings?.rawg_api_key) localStorage.setItem(API_KEY, settings.rawg_api_key);
      else if (localRawgKey) { localStorage.setItem(API_KEY, localRawgKey); await syncRawgKeyToCloud(localRawgKey); }
      else localStorage.removeItem(API_KEY);
    }
    setCloudStatus('Synced');
    $('#auth-modal').close();
    toast('Cloud library connected.');
    } finally {
      if (activatingUserId === user.id) activatingUserId = null;
    }
  }
  async function handleCloudSession(session) {
    if (!session?.user) {
      if (cloudUser) {
        if (cloudChannel) { await cloudClient.removeChannel(cloudChannel); cloudChannel = null; }
        cloudUser = null; cloudReady = false; localStorage.removeItem(API_KEY); games = loadGames(); render();
      }
      setCloudStatus(isCloudConfigured() ? 'Not synced' : 'Setup needed');
      return;
    }
    if (cloudUser?.id === session.user.id && cloudReady) return;
    if (cloudChannel && cloudUser?.id !== session.user.id) { await cloudClient.removeChannel(cloudChannel); cloudChannel = null; }
    try { await activateCloudAccount(session.user); }
    catch (error) { cloudReady = false; setCloudStatus('Sync unavailable'); toast(`Cloud sync error: ${error.message}`); }
  }
  function initializeCloud() {
    const config = window.SAVEPOINT_CONFIG || {};
    if (!config.supabaseUrl || !config.supabaseAnonKey) { setCloudStatus('Setup needed'); return; }
    if (!window.supabase?.createClient) { setCloudStatus('Cloud SDK unavailable'); return; }
    cloudClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
    cloudClient.auth.onAuthStateChange((_event, session) => setTimeout(() => handleCloudSession(session), 0));
    cloudClient.auth.getSession().then(({ data, error }) => {
      if (error) { setCloudStatus('Sign-in unavailable'); return; }
      if (data.session) handleCloudSession(data.session);
      else setCloudStatus('Not synced');
    });
  }
  function showAuthDialog() {
    const ready = isCloudConfigured();
    ['#auth-email', '#auth-password', '#auth-submit'].forEach(selector => { $(selector).disabled = !ready; });
    $('#auth-mode-toggle').hidden = !ready;
    $('#auth-message').textContent = ready ? '' : 'Cloud sync needs a Supabase project. Follow SUPABASE_SETUP.md, then add its URL and public key to config.js.';
    $('#auth-description').textContent = ready
      ? 'Sign in on each device with the same account. Your library and RAWG key will sync automatically.'
      : 'Connect a Supabase project once to share your library between devices.';
    $('#auth-modal').showModal();
  }
  function setAuthMode(mode) {
    authMode = mode;
    const signingUp = mode === 'signup';
    $('#auth-title').textContent = signingUp ? 'Create your account' : 'Sync across devices';
    $('#auth-submit').textContent = signingUp ? 'Create account' : 'Sign in';
    $('#auth-mode-toggle').textContent = signingUp ? 'Already have an account? Sign in' : 'Create an account';
    $('#auth-password').autocomplete = signingUp ? 'new-password' : 'current-password';
    $('#auth-message').textContent = '';
  }
  function applyTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = normalized;
    const toggle = $('#theme-toggle');
    const nextMode = normalized === 'dark' ? 'light' : 'dark';
    toggle.setAttribute('aria-label', `Switch to ${nextMode} mode`);
    toggle.title = `Switch to ${nextMode} mode`;
    toggle.querySelector('.theme-icon').textContent = normalized === 'dark' ? '☼' : '☾';
    toggle.querySelector('.theme-label').textContent = `${nextMode[0].toUpperCase()}${nextMode.slice(1)} mode`;
    document.querySelector('meta[name="theme-color"]').content = normalized === 'dark' ? '#171A21' : '#f5f1e8';
  }
  function toast(message) {
    const el = $('#toast'); el.textContent = message; el.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
  }
  function statusLabel(status) { return ({ 'currently-playing': 'In progress', completed: 'Completed', 'on-hold': 'On hold' })[status] || 'In progress'; }
  function render() {
    const counts = {
      all: games.length,
      'currently-playing': games.filter(game => game.status === 'currently-playing').length,
      completed: games.filter(game => game.status === 'completed').length,
      'on-hold': games.filter(game => game.status === 'on-hold').length
    };
    $('#stat-total').textContent = counts.all;
    $('#stat-completed').textContent = counts.completed;
    $('#stat-playing').textContent = counts['currently-playing'];
    $('#nav-count').textContent = counts.all;
    $('#pill-all').textContent = counts.all;
    $('#pill-playing').textContent = counts['currently-playing'];
    $('#pill-completed').textContent = counts.completed;
    $('#pill-hold').textContent = counts['on-hold'];

    const query = $('#library-search').value.trim().toLowerCase();
    let visible = games.filter(game => (activeFilter === 'all' || game.status === activeFilter) && (!query || `${game.name} ${game.platforms} ${game.synopsis}`.toLowerCase().includes(query)));
    visible = [...visible].sort((a, b) => sortMode === 'name' ? a.name.localeCompare(b.name) : (b.addedAt || 0) - (a.addedAt || 0));
    $('#sort-button').innerHTML = `${sortMode === 'recent' ? 'Recently added' : 'Title A–Z'} <span>⌄</span>`;
    const grid = $('#game-grid');
    grid.innerHTML = visible.map(game => {
      const poster = game.poster
        ? `<img class="poster" src="${escapeHtml(game.poster)}" alt="${escapeHtml(game.name)} poster" loading="lazy" onerror="this.hidden=true;this.nextElementSibling.hidden=false" /><div class="poster-placeholder" hidden>${escapeHtml(game.name)}</div>`
        : `<div class="poster-placeholder">${escapeHtml(game.name)}</div>`;
      const rating = game.myRating !== '' && game.myRating != null ? `<span class="rating-chip personal"><b>★ ${escapeHtml(game.myRating)}</b> / 10</span>` : '';
      const ign = game.ign !== '' && game.ign != null ? `<span class="rating-chip">IGN <b>${escapeHtml(game.ign)}</b></span>` : '';
      const meta = game.metacritic !== '' && game.metacritic != null ? `<span class="rating-chip">MC <b>${escapeHtml(game.metacritic)}</b></span>` : '';
      const opencritic = game.opencritic !== '' && game.opencritic != null ? `<span class="rating-chip">OC <b>${escapeHtml(game.opencritic)}</b></span>` : '';
      return `<article class="game-card" data-edit="${escapeHtml(game.id)}"><div class="poster-wrap">${poster}<span class="status-badge ${escapeHtml(game.status)}">${escapeHtml(statusLabel(game.status))}</span>${rating ? `<span class="poster-rating"><span>★</span>${escapeHtml(game.myRating)}</span>` : ''}</div><div class="game-card-info"><div class="game-title-row"><h3 class="game-title">${escapeHtml(game.name)}</h3><button class="card-more" aria-label="View ${escapeHtml(game.name)} details" data-edit="${escapeHtml(game.id)}">···</button></div><div class="game-meta">${escapeHtml(game.releaseDate ? game.releaseDate.slice(0, 4) : 'Release date unknown')}${game.platforms ? ` · ${escapeHtml(game.platforms)}` : ''}</div>${rating || ign || meta || opencritic ? `<div class="rating-strip">${rating}${ign}${meta}${opencritic}</div>` : ''}</div></article>`;
    }).join('');
    $('#empty-state').hidden = games.length !== 0;
    $('#no-results').hidden = !(games.length > 0 && visible.length === 0);
    $('#game-grid').hidden = visible.length === 0;
    $$('.filter-pill').forEach(button => button.classList.toggle('selected', button.dataset.filter === activeFilter));
    $$('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.filter === activeFilter));
  }

  function openGameEditor(game = {}) {
    $('#game-id').value = game.id || '';
    $('#modal-title').textContent = game.id ? 'Edit game details' : 'Add a game';
    $('#game-name').value = game.name || '';
    $('#game-poster').value = game.poster || '';
    $('#game-date').value = game.releaseDate || '';
    $('#game-platforms').value = game.platforms || '';
    $('#game-synopsis').value = game.synopsis || '';
    $('#game-status').value = game.status || 'currently-playing';
    $('#game-my-rating').value = game.myRating ?? '';
    $('#game-ign').value = game.ign ?? '';
    $('#game-meta').value = game.metacritic ?? '';
    $('#game-opencritic').value = game.opencritic ?? '';
    $('#delete-game').hidden = !game.id;
    $('#game-modal').showModal();
    $('#game-name').focus();
  }
  function formatReleaseDate(date) {
    if (!date) return 'Release date unavailable';
    const parsed = new Date(`${date}T12:00:00`);
    return Number.isNaN(parsed.getTime()) ? date : new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'long', day: 'numeric' }).format(parsed);
  }
  function openGameDetails(game) {
    viewedGame = game;
    $('#details-title').textContent = game.name || 'Game details';
    $('#details-status').textContent = statusLabel(game.status);
    $('#details-status').className = `status-badge ${escapeHtml(game.status)}`;
    $('#details-release').textContent = formatReleaseDate(game.releaseDate);
    $('#details-platforms').textContent = game.platforms || 'Platform details unavailable';
    $('#details-synopsis').textContent = game.synopsis || 'No synopsis is available for this game yet.';
    $('#details-mine').textContent = game.myRating || '—';
    $('#details-ign').textContent = game.ign || '—';
    $('#details-meta').textContent = game.metacritic || '—';
    $('#details-opencritic').textContent = game.opencritic || '—';
    $('#details-rawg').textContent = game.rawgRating || '—';
    const image = $('#details-poster');
    const fallback = $('#details-poster-fallback');
    image.hidden = !game.poster;
    image.src = game.poster || '';
    image.alt = `${game.name || 'Game'} poster`;
    image.onerror = () => { image.hidden = true; fallback.hidden = false; };
    fallback.textContent = game.name || 'Game poster';
    fallback.hidden = Boolean(game.poster);
    const isSaved = games.some(item => item.id === game.id);
    $('#details-add').textContent = isSaved ? 'Done' : 'Add to library';
    $('#details-edit').hidden = !isSaved;
    if (!$('#details-modal').open) $('#details-modal').showModal();
  }
  function openRawgSearch() {
    $('#rawg-results').innerHTML = '';
    $('#rawg-query').value = '';
    $('#rawg-message').textContent = localStorage.getItem(API_KEY) ? 'Search the RAWG game database by title.' : 'Add your RAWG API key in settings to search the game database.';
    $('#search-modal').showModal();
    setTimeout(() => $('#rawg-query').focus(), 50);
  }
  function cleanSynopsis(text = '') { return String(text).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200); }
  function mapRawgGame(rawg, details = {}) {
    const platformEntries = details.platforms || rawg.platforms || [];
    const platforms = platformEntries.map(item => item.platform?.name || item.name).filter(Boolean).join(', ');
    return {
      id: String(rawg.id || details.id || `manual-${Date.now()}`), name: rawg.name || details.name || '',
      poster: details.background_image || rawg.background_image || '', releaseDate: details.released || rawg.released || '',
      platforms, synopsis: cleanSynopsis(details.description_raw || details.description || rawg.description_raw || ''),
      status: 'currently-playing', myRating: '', ign: '', metacritic: rawg.metacritic ?? details.metacritic ?? '',
      opencritic: '', rawgRating: details.rating ?? rawg.rating ?? '', addedAt: Date.now()
    };
  }
  function selectFilter(filter) {
    activeFilter = filter; render();
    if (window.innerWidth < 760) $('#shelf-heading').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('#add-game').addEventListener('click', openRawgSearch);
  $('#cloud-auth-button').addEventListener('click', async () => {
    if (!cloudUser) { setAuthMode('signin'); showAuthDialog(); return; }
    const { error } = await cloudClient.auth.signOut();
    if (error) toast(`Sign-out failed: ${error.message}`);
  });
  $('#auth-mode-toggle').addEventListener('click', () => setAuthMode(authMode === 'signin' ? 'signup' : 'signin'));
  $('#auth-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!isCloudConfigured() || !cloudClient) { showAuthDialog(); return; }
    const email = $('#auth-email').value.trim();
    const password = $('#auth-password').value;
    $('#auth-submit').disabled = true;
    $('#auth-message').textContent = authMode === 'signup' ? 'Creating your account…' : 'Signing in…';
    const result = authMode === 'signup'
      ? await cloudClient.auth.signUp({ email, password, options: { emailRedirectTo: window.location.href } })
      : await cloudClient.auth.signInWithPassword({ email, password });
    $('#auth-submit').disabled = false;
    if (result.error) { $('#auth-message').textContent = result.error.message; return; }
    if (authMode === 'signup' && !result.data.session) {
      $('#auth-message').textContent = 'Account created. Check your email to confirm, then sign in.';
      return;
    }
    if (result.data.session) handleCloudSession(result.data.session);
  });
  $('#theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('little-save-point-theme-v1', next); applyTheme(next);
  });
  $('#empty-add').addEventListener('click', openRawgSearch);
  $('#settings-open').addEventListener('click', () => { $('#api-key').value = localStorage.getItem(API_KEY) || ''; $('#settings-modal').showModal(); });
  $('#settings-avatar').addEventListener('click', () => { $('#api-key').value = localStorage.getItem(API_KEY) || ''; $('#settings-modal').showModal(); });
  $('#manual-add').addEventListener('click', () => { $('#search-modal').close(); openGameEditor(); });
  $('#settings-form').addEventListener('submit', async event => {
    event.preventDefault(); const key = $('#api-key').value.trim();
    if (key) localStorage.setItem(API_KEY, key); else localStorage.removeItem(API_KEY);
    if (cloudReady) {
      try { await syncRawgKeyToCloud(key); }
      catch (error) { toast(`Could not sync RAWG key: ${error.message}`); }
    }
    $('#settings-modal').close(); toast(key ? 'RAWG search is ready.' : 'RAWG API key removed.');
    if (returnToSearch) { returnToSearch = false; if (key) openRawgSearch(); }
  });
  $('#rawg-settings').addEventListener('click', () => {
    returnToSearch = true; $('#search-modal').close();
    $('#api-key').value = localStorage.getItem(API_KEY) || ''; $('#settings-modal').showModal();
  });
  $$('.nav-item, .filter-pill').forEach(button => button.addEventListener('click', () => selectFilter(button.dataset.filter)));
  $('#library-search').addEventListener('input', render);
  $('#sort-button').addEventListener('click', () => { sortMode = sortMode === 'recent' ? 'name' : 'recent'; render(); });
  $('#game-grid').addEventListener('click', event => {
    const target = event.target.closest('[data-edit]'); if (!target) return;
    const game = games.find(item => item.id === target.dataset.edit); if (game) openGameDetails(game);
  });
  $('#game-form').addEventListener('submit', event => {
    event.preventDefault();
    const existingId = $('#game-id').value;
    const savedVersion = games.find(item => item.id === existingId);
    const game = {
      id: existingId || `manual-${Date.now()}`, name: $('#game-name').value.trim(), poster: $('#game-poster').value.trim(),
      releaseDate: $('#game-date').value, platforms: $('#game-platforms').value.trim(), synopsis: $('#game-synopsis').value.trim(),
      status: $('#game-status').value, myRating: $('#game-my-rating').value, ign: $('#game-ign').value,
      metacritic: $('#game-meta').value, opencritic: $('#game-opencritic').value,
      addedAt: savedVersion?.addedAt || Date.now()
    };
    if (savedVersion) games = games.map(item => item.id === existingId ? game : item); else games.unshift(game);
    activeFilter = 'all'; persist(); $('#game-modal').close(); render();
    toast(savedVersion ? 'Game details updated.' : 'Game added to library.');
    openGameDetails(game);
  });
  $('#delete-game').addEventListener('click', async () => {
    const id = $('#game-id').value; games = games.filter(game => game.id !== id); persist(); $('#game-modal').close(); render(); toast('Game removed from library.');
    await deleteCloudGame(id);
  });
  $('#details-add').addEventListener('click', () => {
    if (!viewedGame) return;
    const existing = games.find(item => item.id === viewedGame.id);
    if (existing) { $('#details-modal').close(); return; }
    const addedGame = { ...viewedGame, status: 'currently-playing', addedAt: Date.now() };
    games.unshift(addedGame); activeFilter = 'all'; persist(); render();
    openGameDetails(addedGame); toast('Game added to library.');
  });
  $('#details-edit').addEventListener('click', () => {
    if (!viewedGame) return;
    $('#details-modal').close(); openGameEditor(viewedGame);
  });
  $$('[data-close]').forEach(button => button.addEventListener('click', () => $(`#${button.dataset.close}`).close()));
  $$('.modal').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }));
  $('#rawg-search-form').addEventListener('submit', async event => {
    event.preventDefault(); const apiKey = localStorage.getItem(API_KEY); const query = $('#rawg-query').value.trim();
    if (!apiKey) { $('#rawg-message').textContent = 'Add your RAWG API key in settings first, then search again.'; return; }
    const message = $('#rawg-message'); const results = $('#rawg-results');
    message.textContent = 'Looking for your game…'; results.innerHTML = '';
    try {
      const url = new URL('https://api.rawg.io/api/games'); url.searchParams.set('key', apiKey); url.searchParams.set('search', query); url.searchParams.set('page_size', '8');
      const response = await fetch(url); const data = await response.json();
      if (!response.ok) throw new Error(data.detail || data.error || 'RAWG could not complete that search. Check your API key.');
      if (!data.results?.length) { message.textContent = 'No games found. Try another title or add it by hand.'; return; }
      message.textContent = `${data.results.length} ${data.results.length === 1 ? 'game' : 'games'} found — select a title to add it to your library.`;
      results.innerHTML = data.results.map(game => `<button class="rawg-result" data-rawg-id="${escapeHtml(game.id)}"><img class="rawg-thumb" src="${escapeHtml(game.background_image || '')}" alt="" onerror="this.style.visibility='hidden'" /><span class="rawg-result-copy"><span class="rawg-result-title">${escapeHtml(game.name)}</span><span class="rawg-result-meta">${escapeHtml(game.released || 'Release date unknown')}${game.metacritic ? ` · Metacritic ${escapeHtml(game.metacritic)}` : ''}</span></span><span class="rawg-result-arrow">↗</span></button>`).join('');
      results.querySelectorAll('[data-rawg-id]').forEach(button => button.addEventListener('click', () => chooseRawgGame(data.results.find(game => String(game.id) === button.dataset.rawgId), apiKey)));
    } catch (error) { message.textContent = error.message || 'Search failed. Check your connection and API key.'; }
  });

  async function chooseRawgGame(rawg, apiKey) {
    const message = $('#rawg-message'); message.textContent = 'Gathering the game details…';
    try {
      const url = new URL(`https://api.rawg.io/api/games/${encodeURIComponent(rawg.id)}`); url.searchParams.set('key', apiKey);
      const response = await fetch(url); const details = response.ok ? await response.json() : {};
      showSelectedRawgGame(mapRawgGame(rawg, details));
    } catch {
      showSelectedRawgGame(mapRawgGame(rawg));
    }
  }
  function showSelectedRawgGame(game) {
    const savedVersion = games.find(item => item.id === game.id);
    const selectedGame = savedVersion || { ...game, status: 'currently-playing', addedAt: Date.now() };
    if (!savedVersion) {
      games.unshift(selectedGame); activeFilter = 'all'; persist(); render();
      toast('Game added to library.');
    }
    $('#search-modal').close(); openGameDetails(selectedGame);
  }

  applyTheme(document.documentElement.dataset.theme || 'dark');
  render();
  setAuthMode('signin');
  initializeCloud();
})();
