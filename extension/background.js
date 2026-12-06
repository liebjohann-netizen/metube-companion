'use strict';

// In Chromium this script runs as a service worker and does not know
// browser.*; in Firefox manifest.json loads compat.js and shared.js first.
if (typeof importScripts === 'function') importScripts('compat.js', 'shared.js');

// Cookies only for the site of the link, and only for these sites. Never all
// cookies of the browser, and never google.com: those are the whole Google
// account (mail, drive), yt-dlp only needs the youtube.com ones.
const COOKIE_SITES = [
  { host: /(^|\.)(youtube\.com|youtu\.be)$/, root: 'https://www.youtube.com/' },
  { host: /(^|\.)instagram\.com$/, root: 'https://www.instagram.com/' },
  { host: /(^|\.)tiktok\.com$/, root: 'https://www.tiktok.com/' },
];

function netscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    lines.push([
      c.domain,
      c.domain.startsWith('.') ? 'TRUE' : 'FALSE',
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      c.expirationDate ? Math.floor(c.expirationDate) : 0,
      c.name,
      c.value
    ].join('\t'));
  }
  return lines.join('\n') + '\n';
}

async function collectCookies(url) {
  let host = '';
  try { host = new URL(url).hostname; } catch (_) { /* no cookies */ }
  const roots = COOKIE_SITES.filter((s) => s.host.test(host)).map((s) => s.root);

  const seen = new Set();
  const cookies = [];
  for (const root of roots) {
    let list = [];
    try {
      list = await browser.cookies.getAll({ url: root });
    } catch (_) {
      continue; // cookies not allowed in the settings, that is fine
    }
    for (const c of list) {
      const key = [c.domain, c.path, c.name].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      cookies.push(c);
    }
  }
  return cookies;
}

// Spoken language (rules in shared.js), from the watch page that the
// instance fetches (/yt/<id>, as in the web UI). On error: German.
async function detectLang(url) {
  try {
    const id = ytId(url);
    if (!id) return 'de';
    const res = await ifetch((await getBase()) + '/ext/yt/' + id);
    return res.ok ? langFromWatchPage(await res.text()) : 'de';
  } catch (_) {
    return 'de';
  }
}

async function send(url, kind, folder = '') {
  if (!isWebUrl(url)) throw new Error('That is not a link.');
  const base = await getBase();
  if ((url + '/').startsWith(base + '/')) throw new Error('That is the MeTube page itself, not the video.');

  const { sendCookies } = await browser.storage.local.get('sendCookies');
  const cookies = sendCookies && cookieSafe(base) ? await collectCookies(url) : [];
  if (cookies.length) {
    const form = new FormData();
    form.append('cookies', new Blob([netscape(cookies)], { type: 'text/plain' }), 'cookies.txt');
    await extPost('/ext/upload-cookies', form);
  }

  const { prefs } = await browser.storage.local.get('prefs');
  const body = Object.assign({ url }, buildPayload(kind, prefs));
  if (folder && typeof folder === 'string') body.folder = folder;
  if (kind === 'captions') body.subtitle_language = await detectLang(url);
  checkAddResult(await extPost('/ext/add', body));
  return { n: cookies.length, lang: body.subtitle_language, folder };
}

async function flashBadge(bad) {
  try {
    await browser.browserAction.setBadgeText({ text: bad ? '!' : '✓' });
    await browser.browserAction.setBadgeBackgroundColor({ color: bad ? '#b3261e' : '#178a4c' });
  } catch (_) { /* ignore */ }
  setTimeout(() => browser.browserAction.setBadgeText({ text: '' }).catch(() => {}), 6000);
}

async function notify(title, message) {
  try {
    await browser.notifications.create({
      type: 'basic',
      // Chromium accepts only PNG for notifications; SVG is rejected.
      iconUrl: browser.runtime.getURL('icon-48.png'),
      title,
      message
    });
  } catch (_) { /* the notification is an extra, the badge is enough */ }
}

browser.runtime.onInstalled.addListener(({ reason }) => {
  // First install: open the settings so the user picks the instance.
  if (reason === 'install') browser.runtime.openOptionsPage();
  browser.contextMenus.create({
    id: 'metube-link',
    title: 'Send to MeTube',
    contexts: ['link', 'page']
  });
});

browser.contextMenus.onClicked.addListener(async (info) => {
  if (info.menuItemId !== 'metube-link') return;
  const url = info.linkUrl || info.pageUrl;
  try {
    const { n } = await startSend(url, 'video');
    await flashBadge();
    await notify('MeTube', n ? 'Link sent with cookies.' : 'Link sent (without cookies).');
  } catch (e) {
    await flashBadge(true);
    await notify('MeTube: error', e.message);
  }
});

function normTitle(s) {
  return String(s || '')
    .replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const MEDIA_EXT = /\.(mp4|webm|mkv|mov|m4v|m4a|mp3|opus|ogg|wav|flac)$/i;

async function recordArchive(newIds = [], newTitles = []) {
  const { archiveIds = [], archiveTitles = [] } = await browser.storage.local.get(['archiveIds', 'archiveTitles']);
  const idSet = new Set(archiveIds);
  const titleSet = new Set(archiveTitles);
  let changed = false;
  for (const id of newIds) {
    if (id && !idSet.has(id)) { idSet.add(id); changed = true; }
  }
  for (const t of newTitles) {
    if (t && !titleSet.has(t)) { titleSet.add(t); changed = true; }
  }
  if (changed) {
    await browser.storage.local.set({
      archiveIds: Array.from(idSet),
      archiveTitles: Array.from(titleSet),
    });
  }
  return { idSet, titleSet };
}

async function libraryStatus() {
  const base = await getBase();
  const liveIds = new Set();
  const liveTitles = new Set();
  let connected = false;
  let error = '';

  try {
    const hRes = await ifetch(base + '/ext/history');
    if (hRes.ok) {
      connected = true;
      const h = await hRes.json();
      for (const item of [].concat(h.queue || [], h.pending || [], h.done || [])) {
        if (item.status === 'error') continue;
        const id = ytId(item.url || '') || (typeof item.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(item.id) ? item.id : '');
        if (id) liveIds.add(id);
        const nt = normTitle(item.title);
        if (nt) liveTitles.add(nt);
      }
    } else {
      error = 'HTTP ' + hRes.status;
    }
  } catch (e) {
    error = e.message || 'unreachable';
  }

  try {
    const fRes = await ifetch(base + '/files/');
    if (fRes.ok) {
      connected = true;
      const entries = await fRes.json();
      for (const entry of entries) {
        if (!entry || entry.type !== 'file' || !entry.name || !MEDIA_EXT.test(entry.name)) continue;
        const baseName = entry.name.replace(/\.[^.]+$/, '');
        const m = baseName.match(/\[([A-Za-z0-9_-]{11})\]$/);
        if (m) liveIds.add(m[1]);
        const nt = normTitle(baseName);
        if (nt) liveTitles.add(nt);
      }
    }
  } catch (_) { /* files listing is optional */ }

  // Also read server-side permanent archive (.downloaded-ids.txt),
  // Jellyfin-watched queue (.watched-ids.json), and OfflineMedia phone sync
  // (.offlinemedia-events.json) so watched status + like/neutral/dislike
  // ratings flow automatically back to YouTube.
  const serverArchiveIds = new Set();
  const serverArchiveTitles = new Set();
  const watchedIds = [];
  const offlineEvents = [];

  try {
    const aRes = await ifetch(base + '/ext/download/.downloaded-ids.txt');
    if (aRes.ok) {
      connected = true;
      for (const line of (await aRes.text()).split('\n')) {
        const s = line.trim();
        if (!s) continue;
        const [vid, ...rest] = s.split('\t');
        if (/^[A-Za-z0-9_-]{11}$/.test(vid)) serverArchiveIds.add(vid);
        const nt = normTitle(rest.join('\t'));
        if (nt) serverArchiveTitles.add(nt);
      }
    }
  } catch (_) { /* optional */ }

  try {
    const wRes = await ifetch(base + '/ext/download/.watched-ids.json');
    if (wRes.ok) {
      connected = true;
      const wData = await wRes.json();
      for (const entry of (wData && wData.watched) || []) {
        const vid = entry && entry.id;
        if (typeof vid === 'string' && /^[A-Za-z0-9_-]{11}$/.test(vid)) {
          watchedIds.push(vid);
          serverArchiveIds.add(vid);
        }
        const nt = normTitle(entry && entry.title);
        if (nt) serverArchiveTitles.add(nt);
      }
    }
  } catch (_) { /* optional */ }

  try {
    const eRes = await ifetch(base + '/ext/download/.offlinemedia-events.json');
    if (eRes.ok) {
      connected = true;
      const eData = await eRes.json();
      const rawEvents = eData && eData.events
        ? (Array.isArray(eData.events) ? eData.events : Object.values(eData.events))
        : [];
      for (const ev of rawEvents) {
        if (!ev || !ev.watched) continue;
        const vid = ev.videoId || ev.id;
        if (typeof vid !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
        const rating = ['like', 'dislike', 'neutral'].includes(ev.rating) ? ev.rating : 'neutral';
        offlineEvents.push({
          videoId: vid,
          title: typeof ev.title === 'string' ? ev.title : '',
          watched: true,
          rating,
          updatedAt: Number(ev.updatedAt) || 0,
        });
        serverArchiveIds.add(vid);
        const nt = normTitle(ev.title);
        if (nt) serverArchiveTitles.add(nt);
      }
    }
  } catch (_) { /* optional */ }

  // Merge everything ever seen on the server into the permanent local archive
  // so deleting old videos to free disk space never forgets their IDs.
  const { idSet, titleSet } = await recordArchive(
    new Set([...liveIds, ...serverArchiveIds]),
    new Set([...liveTitles, ...serverArchiveTitles])
  );
  const { ytMarkedWatchedIds = [], ytSyncedEvents = {} } = await browser.storage.local.get([
    'ytMarkedWatchedIds',
    'ytSyncedEvents',
  ]);
  const markedSet = new Set(ytMarkedWatchedIds);

  const pendingOfflineEvents = [];
  const offlineEventIdSet = new Set();
  for (const ev of offlineEvents) {
    const prev = ytSyncedEvents[ev.videoId] || null;
    const needWatched = !prev?.watchedDone && !markedSet.has(ev.videoId);
    const needRemoveWl = !prev?.wlRemoved;
    const needRating = (ev.rating === 'like' || ev.rating === 'dislike') && prev?.rating !== ev.rating;
    if (needWatched || needRemoveWl || needRating) {
      offlineEventIdSet.add(ev.videoId);
      pendingOfflineEvents.push({
        videoId: ev.videoId,
        title: ev.title,
        rating: ev.rating,
        updatedAt: ev.updatedAt,
        needWatched,
        needRemoveWl,
        needRating,
      });
    }
  }

  const pendingWatchedIds = watchedIds.filter((id) => !markedSet.has(id) && !offlineEventIdSet.has(id));

  const onDiskCount = Math.max(liveIds.size, liveTitles.size);
  const archiveCount = Math.max(idSet.size, titleSet.size);

  return {
    ok: connected,
    base,
    error,
    ids: Array.from(idSet),
    titles: Array.from(titleSet),
    count: archiveCount,
    onDiskCount,
    archiveCount,
    watchedCount: watchedIds.length + offlineEvents.length,
    pendingWatchedIds,
    pendingOfflineEvents,
  };
}

browser.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'forget') {
    dropPending(msg.url).then(() => reply(true), () => reply(false));
    return true;
  }
  if (msg && msg.type === 'library-status') {
    libraryStatus().then(reply, (e) => reply({
      ok: false, error: e.message, ids: [], titles: [],
      count: 0, onDiskCount: 0, archiveCount: 0, watchedCount: 0,
      pendingWatchedIds: [], pendingOfflineEvents: [],
    }));
    return true;
  }
  if (msg && msg.type === 'confirm-offline-events') {
    const results = Array.isArray(msg.results) ? msg.results : [];
    browser.storage.local.get(['ytSyncedEvents', 'ytMarkedWatchedIds']).then(
      async ({ ytSyncedEvents = {}, ytMarkedWatchedIds = [] }) => {
        const markedSet = new Set(ytMarkedWatchedIds);
        for (const r of results) {
          if (!r || !r.videoId) continue;
          const prev = ytSyncedEvents[r.videoId] || {};
          ytSyncedEvents[r.videoId] = {
            watchedDone: Boolean(prev.watchedDone || r.watchedDone),
            wlRemoved: Boolean(prev.wlRemoved || r.wlRemoved),
            rating: r.ratingSynced ? r.rating : (prev.rating || 'neutral'),
            updatedAt: r.updatedAt || Date.now(),
          };
          if (r.watchedDone) markedSet.add(r.videoId);
        }
        await browser.storage.local.set({
          ytSyncedEvents,
          ytMarkedWatchedIds: Array.from(markedSet),
        });
        reply({ ok: true, count: results.length });
      },
      () => reply({ ok: false })
    );
    return true;
  }
  if (msg && msg.type === 'confirm-yt-watched') {
    const incoming = Array.isArray(msg.ids) ? msg.ids : [];
    browser.storage.local.get('ytMarkedWatchedIds').then(async ({ ytMarkedWatchedIds = [] }) => {
      const s = new Set(ytMarkedWatchedIds);
      for (const id of incoming) if (id) s.add(id);
      await browser.storage.local.set({ ytMarkedWatchedIds: Array.from(s) });
      reply({ ok: true, total: s.size });
    }, () => reply({ ok: false }));
    return true;
  }
  if (msg && msg.type === 'check-archived') {
    const id = ytId(msg.url || '');
    browser.storage.local.get('archiveIds').then(({ archiveIds = [] }) => {
      reply({ archived: !!(id && archiveIds.includes(id)), id });
    }, () => reply({ archived: false, id: '' }));
    return true;
  }
  if (!msg || msg.type !== 'send') return false;
  startSend(msg.url, msg.kind, msg.folder || '')
    .then((r) => { reply({ ok: true, withCookies: r.n > 0, lang: r.lang, url: r.url, folder: r.folder }); })
    .catch((e) => reply({ ok: false, message: e.message }));
  return true;
});

// If the popup closes mid-send, Chromium may stop the service worker. So the
// job goes into an outbox before the first network call and is picked up
// again on the next alarm.
async function startSend(url, kind, folder = '') {
  url = canonical(url);
  await browser.storage.local.set({ outbox: { url, kind, folder } });
  await ensureAlarm();
  try {
    const r = await send(url, kind, folder);
    const id = ytId(url);
    if (id) await recordArchive([id], []);
    await trackJob(url);
    await browser.storage.local.set({ last: { url } });
    watchFast(url).catch(() => {});
    return Object.assign({ url }, r);
  } finally {
    await browser.storage.local.remove('outbox');
  }
}

// ---- Done notification, independent of the open popup --------------------
// A timer in the service worker dies with it; alarms wake it up again.
const JOB_ALARM = 'metube-jobs';

async function trackJob(url) {
  const { pending = [] } = await browser.storage.local.get('pending');
  if (!pending.some((j) => j.url === url)) pending.push({ url });
  await browser.storage.local.set({ pending: pending.slice(-10) });
  await ensureAlarm();
}

// Chromium allows 30 s, Firefox rounds anything below a minute up to one.
async function ensureAlarm() {
  try {
    await browser.alarms.create(JOB_ALARM, { periodInMinutes: 0.5 });
  } catch (_) {
    await browser.alarms.create(JOB_ALARM, { periodInMinutes: 1 });
  }
}

async function historyItems() {
  const res = await ifetch((await getBase()) + '/ext/history');
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const h = await res.json();
  return [].concat(h.queue || [], h.pending || [], h.done || []);
}

function notifId(url) {
  let h = 0;
  for (let i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) | 0;
  return 'metube-' + (h >>> 0).toString(16);
}

async function notifyItem(item) {
  const title = item.title || item.url;
  const done = item.status === 'finished' && item.filename;
  const id = notifId(item.url || title);
  // The mapping holds target URL and file: clicking the body opens the
  // original, the button downloads the file. Mappings of notifications that
  // are gone (dismissed without a click) are dropped here.
  try {
    const live = await browser.notifications.getAll();
    const stale = Object.keys(await browser.storage.local.get(null))
      .filter((k) => k.startsWith('n:') && !(k.slice(2) in live));
    await browser.storage.local.remove(stale);
  } catch (_) { /* cleanup is an extra */ }
  await browser.storage.local.set({
    ['n:' + id]: { url: item.url || '', filename: done ? item.filename : '' }
  });
  const opts = {
    type: 'basic',
    iconUrl: browser.runtime.getURL('icon-48.png'),
    title: done ? 'MeTube: done' : 'MeTube: error',
    message: done ? title + ' is downloaded.' : title + ': ' + failReason(item)
  };
  // Only Chromium and Firefox know buttons; set as an option, not an empty array.
  if (done) opts.buttons = [{ title: 'Download to this computer', iconUrl: browser.runtime.getURL('icon-48.png') }];
  try {
    await browser.notifications.create(id, opts);
  } catch (_) { /* the notification is an extra */ }
}

// True when a failed job was sent again (YouTube 403, see shouldAutoRetry);
// then it stays pending instead of reporting the error.
async function autoRetry(item) {
  const { retried = {} } = await browser.storage.local.get('retried');
  const now = Date.now();
  if (!shouldAutoRetry(item, retried, now)) return false;
  for (const u of Object.keys(retried)) if (now - retried[u] >= AUTO_RETRY_MS) delete retried[u];
  retried[item.url] = now;
  await browser.storage.local.set({ retried });
  try { await retryJob(item.url, (p, b) => extPost('/ext' + p, b)); return true; } catch (_) { return false; }
}

async function dropPending(url) {
  const { pending = [] } = await browser.storage.local.get('pending');
  await browser.storage.local.set({ pending: pending.filter((j) => j.url !== url) });
}

// Check right after sending while the worker is still alive: short
// downloads report within seconds. Long ones are taken over by the alarm (30 s).
async function watchFast(url) {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    await browser.runtime.getPlatformInfo(); // keeps the worker alive
    const { pending = [] } = await browser.storage.local.get('pending');
    if (!pending.some((j) => j.url === url)) return; // cancelled in the popup
    let item;
    try { item = (await historyItems()).find((x) => x.url === url); } catch (_) { continue; }
    if (!item) continue;
    if (item.status === 'error' && await autoRetry(item)) continue;
    if (item.status === 'finished' || item.status === 'error') {
      await dropPending(url);
      await notifyItem(item);
      return;
    }
  }
}

async function checkJobs() {
  const { pending = [], outbox } = await browser.storage.local.get(['pending', 'outbox']);
  if (!pending.length && !outbox) { await browser.alarms.clear(JOB_ALARM); return; }
  let all;
  try { all = await historyItems(); } catch (_) { return; }

  if (outbox) {
    // Only redo if the first attempt really created nothing.
    if (!all.some((i) => i.url === outbox.url)) {
      try { await send(outbox.url, outbox.kind, outbox.folder || ''); } catch (_) { /* the result shows up in the history */ }
    }
    await browser.storage.local.remove('outbox');
    await trackJob(outbox.url);
    return checkJobs();
  }

  const rest = [];
  for (const job of pending) {
    const item = all.find((i) => i.url === job.url);
    if (!item) continue;
    if (item.status === 'error' && await autoRetry(item)) {
      rest.push(job);
    } else if (item.status === 'finished' || item.status === 'error') {
      await notifyItem(item);
    } else {
      rest.push(job);
    }
  }
  await browser.storage.local.set({ pending: rest });
  if (!rest.length) await browser.alarms.clear(JOB_ALARM);
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === JOB_ALARM) checkJobs();
});

// Button in the done notification: straight to the downloads folder, no dialog.
browser.notifications.onButtonClicked.addListener(async (id, index) => {
  if (index !== 0) return;
  const key = 'n:' + id;
  const { [key]: info } = await browser.storage.local.get(key);
  await browser.storage.local.remove(key);
  if (!info || !info.filename) return;
  const url = (await getBase()) + '/ext/download/' + encPath(relPath(info.filename));
  try { await browser.downloads.download({ url, saveAs: false, headers: await downloadHeaders() }); } catch (_) { /* see popup */ }
  await browser.notifications.clear(id);
});

browser.notifications.onClicked.addListener(async (id) => {
  const key = 'n:' + id;
  const { [key]: info } = await browser.storage.local.get(key);
  await browser.storage.local.remove(key);
  if (info && isWebUrl(info.url)) {
    try { await browser.tabs.create({ url: info.url }); } catch (_) { /* see popup */ }
  }
  browser.notifications.clear(id).catch(() => {});
});

browser.runtime.onStartup.addListener(() => { checkJobs().catch(() => {}); });

// Unpacked install (development): watch the extension's own files and reload
// itself when they change, so nobody has to click reload in the extensions page.
// Store-installed copies (installType 'normal') skip all of this.
const DEV_RELOAD_ALARM = 'dev-auto-reload';
const DEV_WATCH = ['manifest.json', 'background.js', 'compat.js', 'swipe.js', 'swipe.css', 'swipe-yt-bridge.js', 'popup.js', 'shared.js'];

async function devFingerprint() {
  const texts = await Promise.all(DEV_WATCH.map((f) =>
    fetch(browser.runtime.getURL(f), { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => '')));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('\0')));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function devCheckReload() {
  const self = await browser.management.getSelf();
  if (self.installType !== 'development') return;
  const now = await devFingerprint();
  const { devFp } = await browser.storage.session.get('devFp');
  if (!devFp) { await browser.storage.session.set({ devFp: now }); return; }
  if (devFp !== now) browser.runtime.reload();
}

browser.management.getSelf().then((self) => {
  if (self.installType !== 'development') return;
  browser.alarms.create(DEV_RELOAD_ALARM, { periodInMinutes: 0.5 });
  devCheckReload().catch(() => {});
}).catch(() => {});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === DEV_RELOAD_ALARM) devCheckReload().catch(() => {});
});

// After such a reload the old swipe overlay in open YouTube tabs is cut off from
// the extension. Reload those tabs, except one that is playing sound right now.
browser.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'update') return;
  try {
    const tabs = await browser.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const t of tabs) if (!t.audible) browser.tabs.reload(t.id);
  } catch (_) { /* no host permission: tabs stay as they are */ }
});
