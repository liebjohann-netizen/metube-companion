'use strict';

// Smart YouTube Swipe overlay integrated into MeTube Companion.
// - Automatically filters out videos already downloaded on your MeTube server
//   (by YouTube ID AND normalized title) so duplicates are never shown.
// - Right swipe (→ / ⏱): downloads via MeTube Companion + adds to YouTube "Watch Later" (no like yet!)
// - After watching in OfflineMedia on phone: automatically marks watched on YouTube, removes from
//   "Watch Later", and applies 👍 Like / 👎 Dislike / 😐 Neutral via .offlinemedia-events.json.
// - Left swipe  (← / ✕): marks "Not interested" on YouTube (3 s undo grace period)
// - Down swipe  (↓ / ⏭): neutral skip (algorithm stays untouched)
// YouTube enforces Trusted Types → never use innerHTML, build DOM with createElement.
(async () => {
  if (window.__mtcSwipeUiInstalled) return;
  window.__mtcSwipeUiInstalled = true;

  const CHANNEL = 'mtc-swipe-bridge';
  const ORIGIN = 'https://www.youtube.com';
  const KIND_LABELS = { video: 'Video', audio: 'Audio', captions: 'Text' };

  const el = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    for (const k of kids) if (k != null) node.append(k);
    return node;
  };

  function normTitle(s) {
    return String(s || '')
      .replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*$/, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function classifyCategory(title, channel) {
    const ch = String(channel || '').trim();
    const chLow = ch.toLowerCase();
    if (chLow.includes('kurzgesagt')) return 'Kurzgesagt';
    if (chLow === 'simplicissimus') return 'Simplicissimus';
    if (chLow === 'vsauce') return 'Vsauce';
    if (chLow === 'veritasium') return 'Veritasium';
    if (chLow === 'ken') return 'Ken';
    if (chLow === 'studyflix') return 'Studyflix';
    const t = ` ${String(title || '').toLowerCase()} ${chLow} `;
    const has = (list) => list.some((k) => t.includes(k));
    if (has(['south park'])) return 'South Park';
    if (has(['anime', 'manga', 'kurzfilm', 'short film', 'animation', 'ghibli', 'naruto', 'one piece'])) return 'Anime & Kurzfilme';
    if (has(['minecraft', 'elden ring', 'gaming', 'speedrun', 'bossfight', 'gameplay', 'esport', 'nintendo', 'playstation', 'zelda', 'fortnite', 'valorant', 'videospiel', 'clash'])) return 'Gaming';
    if (has(['jazz', 'lofi', 'lo-fi', 'album', 'playlist', 'soundtrack', 'live session', 'concert', 'konzert', 'piano', 'guitar', 'beats'])) return 'Musik';
    if (has(['dopamin', 'habit', 'gewohnheit', 'productiv', 'produktiv', 'kaizen', 'mindset', 'disciplin', 'disziplin', 'focus', 'fokus', 'self-help', 'self improvement', 'procrastin', 'motivation', 'psycholog', 'philosoph', 'stoic', 'stoiz'])) return 'Self-Help';
    if (has(['klima', 'climate', 'umwelt', 'energiewende', 'solar', 'ocean', 'ozean', 'forest', 'wald', 'rewilding', 'ecosystem', 'ökosystem', 'naturschutz', 'planet wild', 'ecosia', 'plastic', 'plastik', 'co2', 'asbest'])) return 'Umwelt';
    if (has(['gehirn', 'brain', 'gesundheit', 'health', 'medizin', 'biolog', 'physik', 'physics', 'universum', 'universe', 'quantum', 'quanten', 'evolution', 'dna', 'kurzgesagt', 'veritasium', 'schlaf', 'sleep', 'ernährung', 'nutrition', 'körper', 'chemie', 'chemical', 'battery', 'batterie', 'wissenschaft', 'science'])) return 'Wissenschaft';
    if (has([' ki ', ' ai ', 'chatgpt', 'openai', 'claude', 'llm', 'robot', 'programm', 'coding', 'linux', 'docker', 'server', 'hardware', 'chip', 'gpu', 'nvidia', 'apple', 'android', 'software', 'tech', 'algorithm', 'hack', 'cyber', 'elektronik', 'fireship', 'linus tech'])) return 'Technik & KI';
    if (has(['wirtschaft', 'finanz', 'aktien', 'etf', 'geld', 'money', 'economy', 'economic', 'inflation', 'bank', 'kapital', 'startup', 'business', 'invest'])) return 'Wirtschaft';
    if (has(['geschichte', 'history', 'krieg', 'war', 'politik', 'politic', 'empire', 'reich', 'mittelalter', 'antike', 'jahrhundert', 'staat', 'demokratie', 'diktat', 'todesstrafe', 'gefängnis', 'prison', 'mrwissen2go', 'arte'])) return 'Geschichte & Politik';
    return 'Dokus';
  }

  // ---- Bridge to swipe-yt-bridge.js (MAIN world) ----------------------------
  let reqSeq = 0;
  const pendingBridge = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.channel !== CHANNEL || ev.data.dir !== 'res') return;
    const entry = pendingBridge.get(ev.data.reqId);
    if (!entry) return;
    pendingBridge.delete(ev.data.reqId);
    clearTimeout(entry.timer);
    entry.resolve(ev.data.res);
  });

  function callBridge(action, payload = {}, timeoutMs = 6000) {
    return new Promise((resolve) => {
      const reqId = ++reqSeq;
      const timer = setTimeout(() => {
        pendingBridge.delete(reqId);
        resolve({ ok: false, reason: 'bridge-timeout' });
      }, timeoutMs);
      pendingBridge.set(reqId, { resolve, timer });
      window.postMessage({ channel: CHANNEL, dir: 'req', reqId, action, payload }, ORIGIN);
    });
  }

  // ---- Persisted state & server library cache -------------------------------
  const stored = await chrome.storage.local.get(['swipeSeen', 'seen', 'swipeOpts']);
  const done = new Set([].concat(stored.seen || [], stored.swipeSeen || []));
  const opts = Object.assign(
    { watchLaterOnRight: true, notInterestedOnLeft: true, autoOpen: true, kind: 'video' },
    stored.swipeOpts || {}
  );
  if (typeof stored.swipeOpts?.watchLaterOnRight !== 'boolean') {
    opts.watchLaterOnRight = true;
  }
  if (!KIND_LABELS[opts.kind]) opts.kind = 'video';

  const existingIds = new Set();
  const existingTitles = new Set();
  const filteredDupIds = new Set();
  let onDiskCount = 0;
  let archiveCount = 0;
  let serverConnected = null; // null = checking, true, false
  let companionBase = 'http://localhost:8082';
  const session = { liked: 0, noped: 0, skipped: 0 };

  function saveOpts() {
    chrome.storage.local.set({ swipeOpts: opts }).catch(() => {});
  }
  function saveSeen() {
    chrome.storage.local.set({ swipeSeen: [...done].slice(-5000) }).catch(() => {});
  }

  function isAlreadyDownloaded(video) {
    if (!video) return false;
    if (video.id && existingIds.has(video.id)) return true;
    const nt = normTitle(video.title);
    if (nt && existingTitles.has(nt)) return true;
    return false;
  }

  // ---- Build DOM ------------------------------------------------------------
  const connDot = el('span', { className: 'mtc-dot' });
  const connText = el('span', { textContent: 'Verbinde mit MeTube Companion …' });
  const connBadge = el('div', { className: 'mtc-conn' }, connDot, connText);

  const statsEl = el('span', { className: 'mtc-stats', textContent: '♥ 0 · ✕ 0 · ⏭ 0' });
  const historyLink = el('a', {
    className: 'mtc-link',
    href: companionBase,
    target: '_blank',
    rel: 'noopener',
    textContent: 'Verlauf ↗',
    title: 'MeTube Companion Web-UI öffnen und Downloads live sehen',
  });
  const closeBtn = el('button', { id: 'mtc-close', type: 'button', textContent: '×', title: 'Schließen (Esc)', ariaLabel: 'Schließen' });

  const header = el('div', { className: 'mtc-header' },
    el('div', { className: 'mtc-brand' },
      el('span', { className: 'mtc-logo', textContent: 'MeTube Companion · Swipe' }),
      connBadge
    ),
    el('div', { className: 'mtc-header-right' }, statsEl, historyLink, closeBtn)
  );

  function syncHeader() {
    statsEl.textContent = `♥ ${session.liked} · ✕ ${session.noped} · ⏭ ${session.skipped}`;
    historyLink.href = companionBase;
    connBadge.className = 'mtc-conn' + (serverConnected === true ? ' ok' : serverConnected === false ? ' err' : '');
    if (serverConnected === true) {
      const archNote = archiveCount > onDiskCount ? ` · ${archiveCount} im Archiv` : '';
      const dupNote = filteredDupIds.size ? ` · ${filteredDupIds.size} Duplikat${filteredDupIds.size === 1 ? '' : 'e'} gefiltert` : '';
      connText.textContent = `Verbunden · ${onDiskCount} auf Disk${archNote}${dupNote}`;
    } else if (serverConnected === false) {
      connText.textContent = 'Companion nicht erreichbar (Einstellungen prüfen)';
    } else {
      connText.textContent = 'Verbinde mit MeTube Companion …';
    }
  }

  const search = el('input', {
    id: 'mtc-search',
    type: 'search',
    placeholder: 'Thema suchen, z. B. Geschichte Doku …',
    ariaLabel: 'Thema suchen',
    value: new URLSearchParams(location.search).get('search_query') || '',
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && search.value.trim()) {
      sessionStorage.setItem('mtc-swipe-reopen', '1');
      location.href = '/results?search_query=' + encodeURIComponent(search.value.trim());
    }
  });

  const wlToggle = el('button', {
    type: 'button',
    className: 'mtc-pill mtc-pill-like',
    title: 'Bei Rechts-Swipe nur auf „Später ansehen“ setzen (Like/Dislike erfolgt erst nach dem Schauen in OfflineMedia)',
  });
  const nopeToggle = el('button', {
    type: 'button',
    className: 'mtc-pill mtc-pill-nope',
    title: 'Bei Links-Swipe „Kein Interesse“ an YouTube melden (trainiert den Algorithmus)',
  });
  const autoToggle = el('button', {
    type: 'button',
    className: 'mtc-pill',
    title: 'Swipe auf der YouTube-Startseite automatisch öffnen',
  });
  const newToYouBtn = el('button', {
    type: 'button',
    className: 'mtc-pill mtc-pill-new',
    textContent: '✨ Neu für mich',
    title: 'YouTube-Filter „Neu für dich“ aktivieren — frische Themen außerhalb der gewohnten Bubble (Taste N)',
  });
  let newToYouActive = false;

  function syncNewToYou() {
    newToYouBtn.classList.toggle('on', newToYouActive);
    newToYouBtn.textContent = newToYouActive ? '✨ Neu für mich: An' : '✨ Neu für mich';
  }

  function syncToggles() {
    wlToggle.classList.toggle('on', opts.watchLaterOnRight);
    wlToggle.textContent = opts.watchLaterOnRight ? '⏱ Später ansehen: An' : '⏱ Später ansehen: Aus';
    nopeToggle.classList.toggle('on', opts.notInterestedOnLeft);
    nopeToggle.textContent = opts.notInterestedOnLeft ? '✕ Kein Interesse: An' : '✕ Kein Interesse: Aus';
    autoToggle.classList.toggle('on', opts.autoOpen);
    autoToggle.textContent = opts.autoOpen ? 'Auto: An' : 'Auto: Aus';
    syncNewToYou();
  }
  wlToggle.onclick = () => { opts.watchLaterOnRight = !opts.watchLaterOnRight; saveOpts(); syncToggles(); };
  nopeToggle.onclick = () => { opts.notInterestedOnLeft = !opts.notInterestedOnLeft; saveOpts(); syncToggles(); };
  autoToggle.onclick = () => { opts.autoOpen = !opts.autoOpen; saveOpts(); syncToggles(); };
  syncToggles();

  const topbar = el('div', { className: 'mtc-topbar' },
    search,
    el('div', { className: 'mtc-toggles' }, newToYouBtn, wlToggle, nopeToggle, autoToggle)
  );

  const durBadge = el('span', { id: 'mtc-dur' });
  const media = el('div', { id: 'mtc-media' });
  const titleEl = el('div', { id: 'mtc-title' });
  const channelEl = el('div', { id: 'mtc-channel' });

  const kindWrap = el('div', { className: 'mtc-kinds', role: 'group', ariaLabel: 'Download-Format' });
  const kindBtns = Object.entries(KIND_LABELS).map(([k, label]) => {
    const b = el('button', { type: 'button', className: 'mtc-kind', textContent: label });
    b.dataset.kind = k;
    b.onpointerdown = (e) => e.stopPropagation();
    b.onclick = (e) => {
      e.stopPropagation();
      opts.kind = k;
      saveOpts();
      syncKinds();
    };
    kindWrap.append(b);
    return b;
  });
  function syncKinds() {
    for (const b of kindBtns) b.classList.toggle('active', b.dataset.kind === opts.kind);
  }
  syncKinds();

  const stamp = el('div', { id: 'mtc-stamp' });
  const card = el('div', { id: 'mtc-card' },
    media,
    el('div', { id: 'mtc-info' }, titleEl, el('div', { id: 'mtc-meta' }, channelEl, kindWrap))
  );
  const stage = el('div', { className: 'mtc-stage' }, stamp, card);

  const undoBtn = el('button', { type: 'button', className: 'mtc-btn mtc-btn-sm', textContent: '↶', title: 'Zurück (Z)', ariaLabel: 'Rückgängig', disabled: true });
  const nopeBtn = el('button', { type: 'button', className: 'mtc-btn mtc-btn-nope', textContent: '✕', title: 'Kein Interesse (←)', ariaLabel: 'Kein Interesse' });
  const skipBtn = el('button', { type: 'button', className: 'mtc-btn mtc-btn-sm mtc-btn-skip', textContent: '⏭', title: 'Neutral überspringen (↓ / Leertaste)', ariaLabel: 'Überspringen ohne Bewertung' });
  const likeBtn = el('button', { type: 'button', className: 'mtc-btn mtc-btn-like', textContent: '⬇', title: 'Laden + Später ansehen (→)', ariaLabel: 'Runterladen und auf Später ansehen' });

  const msg = el('div', { id: 'mtc-msg', role: 'status', ariaLive: 'polite' });
  const hint = el('div', { id: 'mtc-hint', textContent: '← Kein Interesse  ·  ↓ Überspringen  ·  → Laden & Später ansehen  ·  Z Zurück  ·  1/2/3 Format  ·  Esc Schließen' });

  const overlay = el('div', { id: 'mtc-overlay', hidden: true },
    header,
    topbar,
    stage,
    el('div', { className: 'mtc-row' }, undoBtn, nopeBtn, skipBtn, likeBtn),
    msg,
    hint
  );
  const openBtn = el('button', { id: 'mtc-open', type: 'button', textContent: '▶ Companion Swipe' });
  document.body.append(overlay, openBtn);

  function setMsg(text, cls = '') {
    msg.textContent = text;
    msg.className = cls;
  }

  let syncingWatched = false;
  async function syncWatchedToYouTube(pendingIds) {
    if (syncingWatched || !Array.isArray(pendingIds) || !pendingIds.length) return;
    syncingWatched = true;
    try {
      const st = await callBridge('status');
      if (!st || !st.loggedIn) return;
      const marked = [];
      // Mark up to 10 videos per page visit to stay polite to YouTube
      for (const videoId of pendingIds.slice(0, 10)) {
        const r = await callBridge('markWatched', { videoId }, 10000);
        if (r && r.ok) marked.push(videoId);
      }
      if (marked.length) {
        await chrome.runtime.sendMessage({ type: 'confirm-yt-watched', ids: marked });
        if (!overlay.hidden) {
          setMsg(`👁 ${marked.length} in Jellyfin geschaute${marked.length === 1 ? 's Video' : ' Videos'} auf YouTube als gesehen markiert`, 'ok');
        }
      }
    } catch (_) { /* ignore */ } finally {
      syncingWatched = false;
    }
  }

  let syncingOfflineEvents = false;
  async function syncOfflineEventsToYouTube(pendingEvents) {
    if (syncingOfflineEvents || !Array.isArray(pendingEvents) || !pendingEvents.length) return;
    syncingOfflineEvents = true;
    try {
      const st = await callBridge('status');
      if (!st || !st.loggedIn) return;
      const results = [];
      let likeCount = 0;
      let dislikeCount = 0;
      let neutralCount = 0;

      // Sync up to 10 OfflineMedia events per page visit
      for (const ev of pendingEvents.slice(0, 10)) {
        let watchedDone = !ev.needWatched;
        let wlRemoved = !ev.needRemoveWl;
        let ratingSynced = !ev.needRating;

        if (ev.needWatched) {
          const r = await callBridge('markWatched', { videoId: ev.videoId }, 10000);
          if (r && r.ok) watchedDone = true;
        }
        if (ev.needRemoveWl) {
          const r = await callBridge('removeFromWatchLater', { videoId: ev.videoId }, 8000);
          // Treat non-auth failure (e.g. video wasn't in WL) as removed so we don't retry forever
          if ((r && r.ok) || (r && r.reason !== 'not-logged-in' && r.reason !== 'bridge-timeout')) {
            wlRemoved = true;
          }
        }
        if (ev.needRating && ev.rating === 'like') {
          const r = await callBridge('like', { videoId: ev.videoId }, 8000);
          if (r && r.ok) { ratingSynced = true; likeCount += 1; }
        } else if (ev.needRating && ev.rating === 'dislike') {
          const r = await callBridge('dislike', { videoId: ev.videoId }, 8000);
          if (r && r.ok) { ratingSynced = true; dislikeCount += 1; }
        } else if (ev.rating === 'neutral') {
          ratingSynced = true;
          neutralCount += 1;
        }

        if (watchedDone || wlRemoved || ratingSynced) {
          results.push({
            videoId: ev.videoId,
            watchedDone,
            wlRemoved,
            rating: ev.rating,
            ratingSynced,
            updatedAt: ev.updatedAt,
          });
        }
      }

      if (results.length) {
        await chrome.runtime.sendMessage({ type: 'confirm-offline-events', results });
        if (!overlay.hidden) {
          const details = [];
          if (likeCount) details.push(`${likeCount} 👍`);
          if (dislikeCount) details.push(`${dislikeCount} 👎`);
          if (neutralCount) details.push(`${neutralCount} 😐`);
          const suffix = details.length ? ` (${details.join(', ')})` : '';
          setMsg(`✓ ${results.length} OfflineMedia-Video${results.length === 1 ? '' : 's'} an YouTube gemeldet${suffix}`, 'ok');
        }
      }
    } catch (_) { /* ignore */ } finally {
      syncingOfflineEvents = false;
    }
  }

  // ---- Watch Later → phone ---------------------------------------------------
  // Whatever is added to YouTube's "Watch Later" from now on is downloaded
  // (≤ 50 min, not already in the library). What was in it at the first sync
  // is the old backlog and stays ignored. Comparison is against the last
  // snapshot, so removing a video and adding it again counts as new.
  const WL_MAX_SECONDS = 50 * 60;
  async function syncWatchLater() {
    const now = Date.now();
    const st = await chrome.storage.local.get(['wlKnown', 'wlSyncAt']);
    if (st.wlSyncAt && now - st.wlSyncAt < 60 * 1000) return; // another tab just did it
    await chrome.storage.local.set({ wlSyncAt: now });
    const r = await callBridge('readWatchLater', {}, 60000);
    if (!r || !r.ok) return;
    if (!Array.isArray(st.wlKnown)) { // first sync: snapshot = old backlog
      await chrome.storage.local.set({ wlKnown: r.videos.map((v) => v.id) });
      return;
    }
    const known = new Set(st.wlKnown);
    const failed = new Set();
    let sent = 0;
    for (const v of r.videos) {
      if (known.has(v.id) || !v.playable || isAlreadyDownloaded(v)) continue;
      if (!v.seconds || v.seconds > WL_MAX_SECONDS || v.watchedPct >= 90) continue;
      const url = 'https://www.youtube.com/watch?v=' + v.id;
      const res = await chrome.runtime.sendMessage({ type: 'send', url, kind: 'video', folder: classifyCategory(v.title, v.channel) })
        .catch(() => null);
      if (res && res.ok) { sent += 1; existingIds.add(v.id); } else failed.add(v.id); // retried next sync
    }
    await chrome.storage.local.set({ wlKnown: r.videos.map((v) => v.id).filter((id) => !failed.has(id)) });
    if (sent && !overlay.hidden) setMsg(`⏱ ${sent} neue${sent === 1 ? 's' : ''} „Später ansehen“-Video${sent === 1 ? '' : 's'} fürs Handy eingeplant`, 'ok');
  }

  async function refreshLibrary() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'library-status' });
      if (res && res.ok) {
        serverConnected = true;
        if (res.base) companionBase = res.base;
        for (const id of res.ids || []) existingIds.add(id);
        for (const t of res.titles || []) existingTitles.add(t);
        onDiskCount = res.onDiskCount ?? res.count ?? 0;
        archiveCount = Math.max(res.archiveCount ?? res.count ?? 0, existingIds.size, existingTitles.size);
        if (res.pendingOfflineEvents && res.pendingOfflineEvents.length) {
          syncOfflineEventsToYouTube(res.pendingOfflineEvents).catch(() => {});
        }
        if (res.pendingWatchedIds && res.pendingWatchedIds.length) {
          syncWatchedToYouTube(res.pendingWatchedIds).catch(() => {});
        }
      } else {
        serverConnected = false;
      }
    } catch (_) {
      serverConnected = false;
    }
    syncHeader();
  }

  // ---- Queue & undo history -------------------------------------------------
  const queue = [];
  const queuedIds = new Set();
  let current = null;
  let loggedIn = true;
  const undoStack = [];

  async function scan() {
    const res = await callBridge('scan');
    const found = (res && res.ok) ? (res.videos || []) : [];
    if (res && res.ok) {
      loggedIn = !!res.loggedIn;
      if (res.newToYou) {
        newToYouActive = !!res.newToYou.active;
        syncNewToYou();
      }
    }

    for (const v of found) {
      if (!v || !v.id || done.has(v.id) || queuedIds.has(v.id) || (current && current.id === v.id)) continue;
      if (isAlreadyDownloaded(v)) {
        filteredDupIds.add(v.id);
        continue;
      }
      queuedIds.add(v.id);
      queue.push(v);
    }

    if (!found.length) {
      for (const a of document.querySelectorAll('a[href*="/watch?v="]')) {
        if (a.closest('#mtc-overlay, #ys-overlay')) continue;
        let id = '';
        try { id = new URL(a.href, ORIGIN).searchParams.get('v') || ''; } catch (_) { continue; }
        if (!id || done.has(id) || queuedIds.has(id) || (current && current.id === id)) continue;
        const v = { id, title: (a.getAttribute('title') || a.textContent || '').trim(), channel: '', duration: '', views: '', published: '', notInterestedToken: '' };
        if (isAlreadyDownloaded(v)) {
          filteredDupIds.add(v.id);
          continue;
        }
        queuedIds.add(id);
        queue.push(v);
      }
    }
    syncHeader();
  }

  function loadThumbnail(id) {
    media.style.backgroundImage = `url(https://i.ytimg.com/vi/${id}/hqdefault.jpg)`;
    const hi = new Image();
    hi.onload = () => {
      if (current && current.id === id && hi.naturalWidth > 120) {
        media.style.backgroundImage = `url(${hi.src})`;
      }
    };
    hi.src = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
  }

  // Exact upload date ("hochgeladen 06.04.2026 (vor 8 Mon.)"), YouTube's "vor 3 Jahren" only until it is known.
  function uploadedText(iso) {
    const d = new Date(iso + 'T12:00:00');
    const days = Math.floor((Date.now() - d) / 86400000);
    const age = days < 1 ? 'heute' : days < 31 ? `vor ${days} T.` : days < 365 ? `vor ${Math.floor(days / 30.4)} Mon.`
      : `vor ${(days / 365.25).toFixed(1).replace('.', ',')} J.`;
    return `📅 ${d.toLocaleDateString('de-DE')} (${age})`;
  }
  function formatMetaLine(v) {
    return [v.channel, v.views, v.duration && `⏱ ${v.duration}`, v.uploaded ? uploadedText(v.uploaded) : v.published].filter(Boolean).join(' · ');
  }
  function durationText(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }
  const uploadCache = new Map();
  async function loadUploadDate(v) {
    if (v.uploaded && v.duration) return;
    if (!uploadCache.has(v.id)) {
      uploadCache.set(v.id, fetch(`/watch?v=${encodeURIComponent(v.id)}`)
        .then((r) => (r.ok ? r.text() : ''))
        .then((html) => ({
          iso: (html.match(/"uploadDate":"(\d{4}-\d{2}-\d{2})/) || html.match(/"publishDate":"(\d{4}-\d{2}-\d{2})/) || [])[1] || '',
          // Feed cards often carry no length badge; the watch page always has it.
          len: +((html.match(/"lengthSeconds":"(\d+)"/) || [])[1] || 0),
        }))
        .catch(() => ({ iso: '', len: 0 })));
    }
    const { iso, len } = await uploadCache.get(v.id);
    if (iso) v.uploaded = iso;
    if (len && !v.duration) v.duration = durationText(len);
    if ((iso || len) && current && current.id === v.id) {
      channelEl.textContent = formatMetaLine(v);
      durBadge.textContent = v.duration || '';
    }
  }

  async function showCard(v) {
    current = v;
    card.style.transform = '';
    card.style.opacity = '';
    stamp.style.opacity = '0';

    loadThumbnail(v.id);
    durBadge.textContent = v.duration || '';

    const play = el('button', { type: 'button', className: 'mtc-play', textContent: '▶', ariaLabel: 'Vorschau abspielen' });
    play.onclick = (e) => {
      e.stopPropagation();
      media.replaceChildren(el('iframe', {
        src: `https://www.youtube.com/embed/${v.id}?autoplay=1`,
        allow: 'autoplay; fullscreen',
      }));
    };
    play.onpointerdown = (e) => e.stopPropagation();
    media.replaceChildren(play, durBadge);

    titleEl.textContent = v.title || '…';
    channelEl.textContent = formatMetaLine(v);
    loadUploadDate(v);

    // Always: the page shows YouTube's auto-translated title to signed-in users,
    // oEmbed without cookies returns the original one.
    {
      try {
        const r = await fetch(`/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + v.id)}`, { credentials: 'omit' });
        if (r.ok) {
          const o = await r.json();
          if (o.title) v.title = o.title;
          if (!v.channel && o.author_name) v.channel = o.author_name;
          // If the resolved title matches an already-downloaded file, skip automatically!
          if (current && current.id === v.id && isAlreadyDownloaded(v)) {
            filteredDupIds.add(v.id);
            syncHeader();
            current = null;
            next();
            return;
          }
          if (current && current.id === v.id) {
            titleEl.textContent = v.title || v.id;
            channelEl.textContent = formatMetaLine(v);
          }
        }
      } catch (_) {
        if (current && current.id === v.id && !v.title) titleEl.textContent = v.id;
      }
    }
  }

  let retryTimer = null;
  let emptyTries = 0;

  function triggerYouTubeMore() {
    const cont = document.querySelector('ytd-continuation-item-renderer');
    if (cont) {
      try { cont.scrollIntoView({ behavior: 'instant', block: 'end' }); } catch (_) { /* ignore */ }
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  }

  function showEmptyFallback() {
    const topics = ['Doku', 'Wissenschaft', 'Geschichte', 'Technik', 'Wirtschaft', 'Psychologie'];
    const wrap = el('div', { className: 'mtc-empty' },
      el('p', { textContent: 'Auf dieser YouTube-Seite wurden gerade keine Videos gefunden (z. B. Wiedergabeverlauf pausiert oder noch nichts geladen). Wähle ein Thema oder nutze die Suche oben:' }),
      el('div', { className: 'mtc-topics' }, ...topics.map((topic) => {
        const b = el('button', { type: 'button', className: 'mtc-topic', textContent: topic });
        b.onpointerdown = (e) => e.stopPropagation();
        b.onclick = (e) => {
          e.stopPropagation();
          sessionStorage.setItem('mtc-swipe-reopen', '1');
          location.href = '/results?search_query=' + encodeURIComponent(topic);
        };
        return b;
      }))
    );
    media.style.backgroundImage = '';
    media.replaceChildren(wrap);
    titleEl.textContent = 'Starte mit einem Thema';
    channelEl.textContent = 'Klicke ein Thema oben oder tippe in die Suchleiste';
    durBadge.textContent = '';
  }

  // Variety: YouTube's home feed amplifies itself (liked channels come back
  // ever more often). Prefer a channel that was not among the last 5 cards and
  // has been shown least often this session; queue order breaks ties.
  const channelSeen = new Map();
  const recentChannels = [];
  const chKey = (v) => String(v.channel || '').trim().toLowerCase();

  function popNextValid() {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!isAlreadyDownloaded(queue[i])) continue;
      filteredDupIds.add(queue[i].id);
      queuedIds.delete(queue[i].id);
      queue.splice(i, 1);
    }
    if (!queue.length) return null;
    let best = 0;
    let bestScore = Infinity;
    queue.forEach((v, i) => {
      const k = chKey(v);
      const score = k ? (recentChannels.includes(k) ? 1000 : 0) + (channelSeen.get(k) || 0) * 10 + i : i;
      if (score < bestScore) { best = i; bestScore = score; }
    });
    const [item] = queue.splice(best, 1);
    queuedIds.delete(item.id);
    const k = chKey(item);
    if (k) {
      channelSeen.set(k, (channelSeen.get(k) || 0) + 1);
      recentChannels.push(k);
      if (recentChannels.length > 5) recentChannels.shift();
    }
    return item;
  }

  async function next() {
    clearTimeout(retryTimer);
    // Pop immediately from already-buffered queue for instant, snappy swipes!
    let item = popNextValid();
    if (!item) {
      await scan();
      item = popNextValid();
    } else if (queue.length < 6) {
      // Refill silently in the background without blocking the card transition
      scan().then(() => { if (queue.length < 5) triggerYouTubeMore(); }).catch(() => {});
    }
    if (!item && queue.length < 5) triggerYouTubeMore();
    syncHeader();

    if (!item) {
      current = null;
      card.style.transform = '';
      card.style.opacity = '';
      stamp.style.opacity = '0';
      emptyTries += 1;
      if (emptyTries >= 2) {
        showEmptyFallback();
      } else {
        titleEl.textContent = 'Lade mehr neue Videos …';
        channelEl.textContent = '';
        durBadge.textContent = '';
        media.replaceChildren();
        media.style.backgroundImage = '';
      }
      retryTimer = setTimeout(() => { if (!overlay.hidden && !current) next(); }, 1800);
      return;
    }
    emptyTries = 0;
    await showCard(item);
  }

  function pushUndo(item, pendingTimer = null) {
    undoStack.push({ item, pendingTimer });
    if (undoStack.length > 20) undoStack.shift();
    undoBtn.disabled = false;
  }

  async function undo() {
    if (!undoStack.length) return;
    const last = undoStack.pop();
    undoBtn.disabled = undoStack.length === 0;
    if (last.pendingTimer) clearTimeout(last.pendingTimer);
    done.delete(last.item.id);
    saveSeen();
    if (current) {
      queue.unshift(current);
      queuedIds.add(current.id);
    }
    setMsg('↶ Karte zurückgeholt');
    await showCard(last.item);
  }

  async function decide(mode) {
    if (!current) return;
    const item = current;
    const url = `https://www.youtube.com/watch?v=${item.id}`;
    done.add(item.id);
    saveSeen();

    if (mode === 'like') {
      card.style.transform = 'translateX(140vw) rotate(26deg)';
    } else if (mode === 'nope') {
      card.style.transform = 'translateX(-140vw) rotate(-26deg)';
    } else {
      card.style.transform = 'translateY(110vh)';
    }
    card.style.opacity = '0';
    current = null;
    setTimeout(next, 180);

    if (mode === 'skip') {
      session.skipped += 1;
      syncHeader();
      pushUndo(item, null);
      setMsg('⏭ Neutral übersprungen (Algorithmus unverändert)');
      return;
    }

    if (mode === 'nope') {
      session.noped += 1;
      syncHeader();
      if (opts.notInterestedOnLeft && item.notInterestedToken && loggedIn) {
        setMsg('✕ „Kein Interesse“ wird in 3 s an YouTube gemeldet (Z = Rückgängig) …');
        const timer = setTimeout(async () => {
          const r = await callBridge('notInterested', { videoId: item.id, token: item.notInterestedToken });
          if (r && r.ok) setMsg('✓ „Kein Interesse“ an YouTube gemeldet', 'ok');
          else setMsg('Übersprungen');
        }, 3000);
        pushUndo(item, timer);
      } else {
        pushUndo(item, null);
        setMsg(
          opts.notInterestedOnLeft && !item.notInterestedToken
            ? 'Übersprungen (auf Suchseiten hat YouTube kein „Kein Interesse“-Token)'
            : 'Übersprungen'
        );
      }
      return;
    }

    // mode === 'like': Double-check duplicate before downloading
    if (isAlreadyDownloaded(item)) {
      filteredDupIds.add(item.id);
      syncHeader();
      setMsg('Schon in deiner Mediathek vorhanden – nicht doppelt geladen');
      return;
    }

    pushUndo(item, null);
    const kind = opts.kind;
    const label = KIND_LABELS[kind] || 'Video';
    const folder = kind === 'video' ? classifyCategory(item.title, item.channel) : '';
    setMsg(`Lade ${label}${folder ? ` → ${folder}` : ''} über MeTube Companion …`);

    const dlPromise = chrome.runtime.sendMessage({ type: 'send', url, kind, folder })
      .catch((e) => ({ ok: false, message: e?.message || 'Verbindungsfehler' }));
    const wlPromise = opts.watchLaterOnRight
      ? callBridge('addToWatchLater', { videoId: item.id })
      : Promise.resolve({ ok: false, reason: 'disabled' });

    const [dl, wl] = await Promise.all([dlPromise, wlPromise]);
    const parts = [];
    if (dl && dl.ok) {
      session.liked += 1;
      existingIds.add(item.id);
      const nt = normTitle(item.title);
      if (nt) existingTitles.add(nt);
      onDiskCount += 1;
      archiveCount = Math.max(archiveCount + 1, existingIds.size);
      serverConnected = true;
      syncHeader();
      parts.push(`✓ ${label}${folder ? ` → ${folder}` : ''} in Warteschlange`);
    } else {
      parts.push(`⚠ Download: ${(dl && dl.message) || 'Fehler'}`);
    }
    if (opts.watchLaterOnRight) {
      if (wl && wl.ok) parts.push('⏱ auf „Später ansehen“ (Like erst nach dem Schauen)');
      else if (wl && wl.reason === 'not-logged-in') parts.push('nicht bei YouTube eingeloggt');
      else parts.push(`Später ansehen fehlgeschlagen (${wl?.reason || 'unbekannt'})`);
    }
    setMsg(parts.join(' · '), dl && dl.ok ? 'ok' : 'err');
  }

  // ---- Drag / Pointer & Touchpad gestures -----------------------------------
  let startX = null;
  let startY = null;
  card.addEventListener('dragstart', (e) => e.preventDefault());

  function previewDrag(dx, dy) {
    const isDown = dy > 30 && Math.abs(dy) > Math.abs(dx) * 1.25;
    if (isDown) {
      card.style.transform = `translateY(${dy}px)`;
      Object.assign(stamp.style, {
        opacity: String(Math.min(dy / 80, 1)),
        color: '#cbd5e1',
        borderColor: '#cbd5e1',
        left: '50%',
        right: '',
        transform: 'translateX(-50%)',
      });
      stamp.textContent = 'ÜBERSPRINGEN';
    } else {
      card.style.transform = `translateX(${dx}px) rotate(${dx / 22}deg)`;
      if (dx > 0) {
        Object.assign(stamp.style, {
          opacity: String(Math.min(dx / 80, 1)),
          color: '#4ade80',
          borderColor: '#4ade80',
          left: '24px',
          right: '',
          transform: 'rotate(-8deg)',
        });
        stamp.textContent = opts.watchLaterOnRight ? 'LADEN + WL' : 'LADEN';
      } else {
        Object.assign(stamp.style, {
          opacity: String(Math.min(-dx / 80, 1)),
          color: '#f87171',
          borderColor: '#f87171',
          right: '24px',
          left: '',
          transform: 'rotate(8deg)',
        });
        stamp.textContent = opts.notInterestedOnLeft ? 'KEIN INTERESSE' : 'WEG';
      }
    }
  }

  card.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !current) return;
    if (e.target.closest('button, a, input, iframe')) return;
    startX = e.clientX;
    startY = e.clientY;
    try { card.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    card.classList.add('dragging');
  });

  card.addEventListener('pointermove', (e) => {
    if (startX === null) return;
    previewDrag(e.clientX - startX, e.clientY - startY);
  });

  function endDrag(e) {
    if (startX === null) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    startX = null;
    startY = null;
    card.classList.remove('dragging');
    if (dy > 80 && Math.abs(dy) > Math.abs(dx) * 1.25) {
      decide('skip');
    } else if (dx > 80) {
      decide('like');
    } else if (dx < -80) {
      decide('nope');
    } else {
      card.style.transform = '';
      stamp.style.opacity = '0';
    }
  }
  card.addEventListener('pointerup', endDrag);
  card.addEventListener('pointercancel', endDrag);

  // Two-finger horizontal touchpad swipe support
  let wheelAccX = 0;
  let wheelResetTimer = null;
  let wheelCooldownUntil = 0;
  overlay.addEventListener('wheel', (e) => {
    if (overlay.hidden || !current) return;
    if (Math.abs(e.deltaX) < Math.abs(e.deltaY) * 1.2 || Math.abs(e.deltaX) < 4) return;
    e.preventDefault();
    if (Date.now() < wheelCooldownUntil) return;
    // Natural scrolling: swiping fingers right sends negative deltaX on most touchpads; invert so right = +dx
    wheelAccX -= e.deltaX;
    card.classList.add('dragging');
    previewDrag(Math.max(-180, Math.min(180, wheelAccX)), 0);
    clearTimeout(wheelResetTimer);
    if (Math.abs(wheelAccX) >= 95) {
      const dir = wheelAccX > 0 ? 'like' : 'nope';
      wheelAccX = 0;
      wheelCooldownUntil = Date.now() + 700;
      card.classList.remove('dragging');
      decide(dir);
    } else {
      wheelResetTimer = setTimeout(() => {
        wheelAccX = 0;
        card.classList.remove('dragging');
        if (current) { card.style.transform = ''; stamp.style.opacity = '0'; }
      }, 220);
    }
  }, { passive: false });

  undoBtn.onclick = () => undo();
  nopeBtn.onclick = () => decide('nope');
  skipBtn.onclick = () => decide('skip');
  likeBtn.onclick = () => decide('like');

  async function toggleNewToYou(forceOn = null) {
    const wantOn = forceOn === null ? !newToYouActive : !!forceOn;
    if (location.pathname !== '/') {
      sessionStorage.setItem('mtc-swipe-reopen', '1');
      if (wantOn) sessionStorage.setItem('mtc-swipe-newtoyou', '1');
      location.href = '/';
      return;
    }
    const mode = wantOn ? 'newToYou' : 'all';
    const r = await callBridge('selectChip', { mode });
    if (!r || !r.ok) {
      setMsg('Chip „Neu für dich“ auf dieser Seite nicht gefunden (evtl. kurz runterscrollen oder Startseite neu laden)', 'err');
      return;
    }
    newToYouActive = wantOn;
    syncNewToYou();
    queue.length = 0;
    queuedIds.clear();
    current = null;
    emptyTries = 0;
    media.replaceChildren();
    media.style.backgroundImage = '';
    titleEl.textContent = wantOn ? '✨ Lade „Neu für dich“-Videos …' : 'Lade normalen Feed …';
    channelEl.textContent = '';
    durBadge.textContent = '';
    setMsg(wantOn ? '✨ „Neu für dich“-Feed aktiv — frische Videos außerhalb deiner Bubble' : 'Normaler Startseiten-Feed wieder aktiv', 'ok');
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (!overlay.hidden) next(); }, 1100);
  }
  newToYouBtn.onclick = () => toggleNewToYou();

  let dismissedUrl = '';
  async function show(on) {
    overlay.hidden = !on;
    openBtn.hidden = on;
    if (on) {
      dismissedUrl = '';
      emptyTries = 0;
      await refreshLibrary();
      if (location.pathname === '/' && sessionStorage.getItem('mtc-swipe-newtoyou') === '1') {
        sessionStorage.removeItem('mtc-swipe-newtoyou');
        setTimeout(() => { if (!overlay.hidden) toggleNewToYou(true); }, 600);
        return;
      }
      if (!current) next();
    } else {
      dismissedUrl = location.href;
      clearTimeout(retryTimer);
      if (current) {
        queue.unshift(current);
        queuedIds.add(current.id);
        current = null;
      }
      media.replaceChildren();
    }
  }

  closeBtn.onclick = () => show(false);
  openBtn.onclick = () => show(true);

  document.addEventListener('keydown', (e) => {
    if (overlay.hidden) return;
    if (e.target === search || ['INPUT', 'TEXTAREA'].includes(e.target?.tagName)) {
      if (e.key === 'Escape') { search.blur(); show(false); }
      return;
    }
    if (e.key === 'ArrowRight') decide('like');
    else if (e.key === 'ArrowLeft') decide('nope');
    else if (e.key === 'ArrowDown' || e.key === ' ') decide('skip');
    else if (e.key === 'z' || e.key === 'Z' || e.key === 'Backspace') undo();
    else if (e.key === '1') { opts.kind = 'video'; saveOpts(); syncKinds(); }
    else if (e.key === '2') { opts.kind = 'audio'; saveOpts(); syncKinds(); }
    else if (e.key === '3') { opts.kind = 'captions'; saveOpts(); syncKinds(); }
    else if (e.key === 'n' || e.key === 'N') toggleNewToYou();
    else if (e.key === 'Escape') show(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m && m.type === 'toggle-swipe') {
      show(typeof m.open === 'boolean' ? m.open : overlay.hidden);
      reply({ ok: true, open: !overlay.hidden });
      return true;
    }
    return false;
  });

  function maybeAutoOpen(delayMs = 1000) {
    const params = new URLSearchParams(location.search);
    search.value = params.get('search_query') || '';
    const forced = params.get('mtc_swipe') === '1' || sessionStorage.getItem('mtc-swipe-reopen') === '1';
    if (sessionStorage.getItem('mtc-swipe-reopen')) sessionStorage.removeItem('mtc-swipe-reopen');
    if (forced || (opts.autoOpen && ['/', '/results'].includes(location.pathname) && dismissedUrl !== location.href)) {
      setTimeout(() => {
        if (overlay.hidden && (forced || (opts.autoOpen && ['/', '/results'].includes(location.pathname) && dismissedUrl !== location.href))) {
          show(true);
        }
      }, delayMs);
    }
  }

  // Re-trigger on YouTube SPA navigation (clicking Home, searching, etc.)
  let lastPath = location.pathname + location.search;
  window.addEventListener('yt-navigate-finish', () => {
    const nowPath = location.pathname + location.search;
    if (nowPath !== lastPath) {
      lastPath = nowPath;
      queue.length = 0;
      queuedIds.clear();
      if (!overlay.hidden) {
        current = null;
        emptyTries = 0;
        setTimeout(() => { if (!overlay.hidden) next(); }, 600);
      } else {
        maybeAutoOpen(800);
      }
    }
  });

  // Always sync Jellyfin-watched videos to YouTube on any YouTube visit (even if Swipe stays closed)
  setTimeout(() => { refreshLibrary().catch(() => {}); }, 2000);
  // After the library is loaded (dedup), then every 15 min while YouTube is open
  const wlTick = () => refreshLibrary().then(syncWatchLater).catch(() => {});
  setTimeout(wlTick, 8000);
  setInterval(wlTick, 15 * 60 * 1000);

  maybeAutoOpen(1000);
})();
