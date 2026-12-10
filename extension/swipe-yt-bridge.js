'use strict';

// Runs in the MAIN world on https://www.youtube.com/*.
// Reads rich video card metadata + "Not interested" feedback tokens directly
// from YouTube's live Polymer/ViewModel objects (and ytInitialData fallback)
// and performs signed-in youtubei/v1 calls (like + not-interested feedback).
(() => {
  if (window.__mtcSwipeBridgeInstalled) return;
  window.__mtcSwipeBridgeInstalled = true;

  const CHANNEL = 'mtc-swipe-bridge';
  const ORIGIN = 'https://www.youtube.com';

  function getCookie(name) {
    const prefix = name + '=';
    for (const part of document.cookie.split(';')) {
      const s = part.trim();
      if (s.startsWith(prefix)) return decodeURIComponent(s.slice(prefix.length));
    }
    return '';
  }

  async function sha1Hex(text) {
    const data = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-1', data);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function buildAuthHeader() {
    const sapisid = getCookie('SAPISID');
    const p1 = getCookie('__Secure-1PAPISID');
    const p3 = getCookie('__Secure-3PAPISID');
    const main = sapisid || p3 || p1;
    if (!main) return '';
    const ts = Math.floor(Date.now() / 1000);
    const parts = [`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${main} ${ORIGIN}`)}`];
    if (p1) parts.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${p1} ${ORIGIN}`)}`);
    if (p3) parts.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${p3} ${ORIGIN}`)}`);
    return parts.join(' ');
  }

  function ytCfg(key) {
    try {
      if (window.ytcfg && typeof window.ytcfg.get === 'function') return window.ytcfg.get(key);
      if (window.ytcfg && window.ytcfg.data_) return window.ytcfg.data_[key];
    } catch (_) { /* ignore */ }
    return undefined;
  }

  function isLoggedIn() {
    const cfg = ytCfg('LOGGED_IN');
    const hasCookie = !!(getCookie('SAPISID') || getCookie('__Secure-3PAPISID') || getCookie('__Secure-1PAPISID'));
    return hasCookie && cfg !== false;
  }

  async function innertube(endpoint, payload) {
    const auth = await buildAuthHeader();
    if (!auth) return { ok: false, reason: 'not-logged-in' };
    const apiKey = ytCfg('INNERTUBE_API_KEY');
    const context = ytCfg('INNERTUBE_CONTEXT');
    if (!apiKey || !context) return { ok: false, reason: 'no-ytcfg' };

    const headers = {
      'Content-Type': 'application/json',
      'Authorization': auth,
      'X-Origin': ORIGIN,
      'X-Goog-AuthUser': String(ytCfg('SESSION_INDEX') ?? '0'),
      'X-Youtube-Client-Name': String(ytCfg('INNERTUBE_CONTEXT_CLIENT_NAME') ?? '1'),
      'X-Youtube-Client-Version': String(ytCfg('INNERTUBE_CLIENT_VERSION') ?? context?.client?.clientVersion ?? ''),
      'X-Youtube-Bootstrap-Logged-In': 'true',
    };
    const visitor = ytCfg('VISITOR_DATA') || context?.client?.visitorData;
    if (visitor) headers['X-Goog-Visitor-Id'] = visitor;
    const pageId = ytCfg('DELEGATED_SESSION_ID');
    if (pageId) headers['X-Goog-PageId'] = String(pageId);

    const res = await fetch(`${ORIGIN}/youtubei/v1/${endpoint}?key=${encodeURIComponent(apiKey)}&prettyPrint=false`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(Object.assign({ context }, payload)),
    });
    if (!res.ok) return { ok: false, reason: 'http-' + res.status };
    return { ok: true, data: await res.json().catch(() => null) };
  }

  // Every video in "Watch Later" (all pages). Walks the response generically
  // instead of a fixed path, so small layout changes by YouTube don't break it.
  async function readWatchLater() {
    const videos = [];
    let payload = { browseId: 'VLWL' };
    for (let page = 0; page < 30 && payload; page++) {
      const r = await innertube('browse', payload);
      if (!r.ok) return r;
      payload = null;
      (function walk(o) {
        if (!o || typeof o !== 'object') return;
        if (o.playlistVideoRenderer) {
          const v = o.playlistVideoRenderer;
          const overlay = (v.thumbnailOverlays || []).find((x) => x.thumbnailOverlayResumePlaybackRenderer);
          videos.push({
            id: v.videoId,
            title: v.title?.runs?.map((x) => x.text).join('') || v.title?.simpleText || '',
            channel: v.shortBylineText?.runs?.[0]?.text || '',
            seconds: Number(v.lengthSeconds) || 0,
            watchedPct: overlay?.thumbnailOverlayResumePlaybackRenderer?.percentDurationWatched || 0,
            playable: v.isPlayable !== false,
          });
          return;
        }
        const token = o.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (token) payload = { continuation: token };
        for (const k in o) walk(o[k]);
      })(r.data);
    }
    // ponytail: zero videos = probably a YouTube layout change; treated as failure so the
    // baseline is never set from an empty read (an empty Watch Later just waits for its first video).
    if (!videos.length) return { ok: false, reason: 'empty-or-unparsed' };
    return { ok: true, videos: videos.filter((v) => validVideoId(v.id)) };
  }

  function textOf(obj) {
    if (!obj) return '';
    if (typeof obj === 'string') return obj;
    if (typeof obj.simpleText === 'string') return obj.simpleText;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.runs)) return obj.runs.map((r) => r.text || '').join('');
    return '';
  }

  function validVideoId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
  }

  function isPlainOrArray(v) {
    if (!v || typeof v !== 'object') return false;
    if (typeof Node !== 'undefined' && v instanceof Node) return false;
    if (v === window) return false;
    return true;
  }

  // Safely search a YouTube card's data object for the "Not interested"
  // feedback token (bounded BFS, skips DOM nodes so it never stalls).
  function findNotInterestedToken(root) {
    if (!isPlainOrArray(root)) return '';
    const seen = new WeakSet();
    const queue = [{ obj: root, depth: 0 }];
    let fallback = '';
    let visited = 0;

    const POSITIVE_TEXT = /\b(not interested|kein interesse|nicht interessiert)\b/i;
    const NEGATIVE_TEXT = /\b(don't recommend|nicht empfehlen|report|melden|watch later|später|queue|warteschlange|playlist|save|speichern|share|teilen|remove|entfernen)\b/i;
    const POSITIVE_ICON = /^(NOT_INTERESTED|DISMISSAL|BLOCK_OUTLINE)$/i;
    const NEGATIVE_ICON = /^(REMOVE_CIRCLE|FLAG|PLAYLIST|WATCH_LATER|SHARE|ADD_TO_QUEUE|DELETE)/i;

    while (queue.length && visited < 600) {
      const { obj, depth } = queue.shift();
      if (!isPlainOrArray(obj) || seen.has(obj) || depth > 12) continue;
      seen.add(obj);
      visited += 1;

      if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
          if (isPlainOrArray(obj[i])) queue.push({ obj: obj[i], depth: depth + 1 });
        }
        continue;
      }

      if (obj.menuServiceItemRenderer) {
        const m = obj.menuServiceItemRenderer;
        const tok = m?.serviceEndpoint?.feedbackEndpoint?.feedbackToken;
        if (tok) {
          const label = textOf(m.text);
          const icon = m?.icon?.iconType || '';
          if (POSITIVE_ICON.test(icon) || POSITIVE_TEXT.test(label)) return tok;
          if (!fallback && !NEGATIVE_ICON.test(icon) && !NEGATIVE_TEXT.test(label)) fallback = tok;
        }
      }

      if (obj.listItemViewModel) {
        const m = obj.listItemViewModel;
        const cmd = m?.rendererContext?.commandContext?.onTap?.innertubeCommand;
        const tok = cmd?.feedbackEndpoint?.feedbackToken
          || cmd?.multiCommand?.commands?.find((c) => c?.feedbackEndpoint?.feedbackToken)?.feedbackEndpoint?.feedbackToken;
        if (tok) {
          const label = textOf(m.title);
          const icon = m?.leadingImage?.sources?.[0]?.clientResource?.imageName || '';
          if (POSITIVE_ICON.test(icon) || POSITIVE_TEXT.test(label)) return tok;
          if (!fallback && !NEGATIVE_ICON.test(icon) && !NEGATIVE_TEXT.test(label)) fallback = tok;
        }
      }

      for (const k of Object.keys(obj)) {
        if (k === 'parent' || k === 'host' || k === 'ownerDocument' || k.startsWith('__')) continue;
        const v = obj[k];
        if (isPlainOrArray(v)) queue.push({ obj: v, depth: depth + 1 });
      }
    }
    return fallback;
  }

  function extractFromData(data) {
    if (!isPlainOrArray(data)) return null;

    // 1) Classic videoRenderer
    const vr = data.content?.videoRenderer || data.videoRenderer || (validVideoId(data.videoId) ? data : null);
    if (vr && validVideoId(vr.videoId)) {
      return {
        id: vr.videoId,
        title: textOf(vr.title),
        channel: textOf(vr.ownerText) || textOf(vr.longBylineText) || textOf(vr.shortBylineText),
        duration: textOf(vr.lengthText),
        views: textOf(vr.shortViewCountText) || textOf(vr.viewCountText),
        published: textOf(vr.publishedTimeText),
        notInterestedToken: findNotInterestedToken(vr.menu || vr),
      };
    }

    // 2) Modern lockupViewModel
    const lv = data.content?.lockupViewModel || data.lockupViewModel || (data.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? data : null);
    if (lv && validVideoId(lv.contentId)) {
      const meta = lv.metadata?.lockupMetadataViewModel;
      const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
      const rowTexts = rows.map((r) => (r.metadataParts || []).map((p) => textOf(p.text)).filter(Boolean));
      const channel = rowTexts[0]?.[0] || '';
      const views = rowTexts[1]?.[0] || '';
      const published = rowTexts[1]?.[1] || '';

      let duration = '';
      const overlays = lv.contentImage?.thumbnailViewModel?.overlays || [];
      for (const ov of overlays) {
        const badges = ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || [];
        for (const b of badges) {
          const t = b?.thumbnailBadgeViewModel?.text;
          if (t && /\d+:\d+/.test(t)) { duration = t; break; }
        }
      }

      return {
        id: lv.contentId,
        title: textOf(meta?.title),
        channel,
        duration,
        views,
        published,
        notInterestedToken: findNotInterestedToken(meta?.menuButton || lv),
      };
    }

    return null;
  }

  function cardDataOf(node) {
    return node.data
      || node.__data?.data
      || node.inst?.data
      || (typeof node.getData === 'function' ? node.getData() : null);
  }

  // Fallback extraction from ytInitialData (helpful on initial load before all DOM cards hydrate)
  function scanInitialData(byId) {
    const root = window.ytInitialData;
    if (!isPlainOrArray(root)) return;
    const seen = new WeakSet();
    const queue = [root];
    let visited = 0;

    while (queue.length && visited < 4000 && byId.size < 40) {
      const obj = queue.shift();
      if (!isPlainOrArray(obj) || seen.has(obj)) continue;
      seen.add(obj);
      visited += 1;

      if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) if (isPlainOrArray(obj[i])) queue.push(obj[i]);
        continue;
      }

      if (obj.videoRenderer || obj.lockupViewModel) {
        const info = extractFromData(obj);
        if (info && validVideoId(info.id) && !byId.has(info.id)) {
          byId.set(info.id, info);
        }
        continue;
      }

      for (const k of Object.keys(obj)) {
        if (k === 'reelShelfRenderer' || k === 'adSlotRenderer') continue;
        const v = obj[k];
        if (isPlainOrArray(v)) queue.push(v);
      }
    }
  }

  function scanPage() {
    const byId = new Map();
    const cards = document.querySelectorAll(
      'ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model'
    );

    for (const card of cards) {
      if (card.closest('ytd-rich-shelf-renderer[is-shorts], ytd-reel-shelf-renderer')) continue;
      if (card.querySelector('ytd-ad-slot-renderer, ad-badge-view-model')) continue;

      let info = null;
      try { info = extractFromData(cardDataOf(card)); } catch (_) { /* fallback below */ }

      if (info && validVideoId(info.id)) {
        const prev = byId.get(info.id);
        if (!prev || (!prev.notInterestedToken && info.notInterestedToken)) {
          byId.set(info.id, info);
        }
        continue;
      }

      const link = card.querySelector('a[href*="/watch?v="]');
      if (!link) continue;
      let id = '';
      try { id = new URL(link.href, ORIGIN).searchParams.get('v') || ''; } catch (_) { continue; }
      if (!validVideoId(id) || byId.has(id)) continue;

      const titleEl = card.querySelector('#video-title, h3 a, .yt-lockup-metadata-view-model-wiz__title');
      const chanEl = card.querySelector('ytd-channel-name a, #channel-name a, .yt-core-attributed-string__link');
      const durEl = card.querySelector('ytd-thumbnail-overlay-time-status-renderer, badge-shape .badge-shape-wiz__text');
      byId.set(id, {
        id,
        title: (titleEl?.textContent || '').trim(),
        channel: (chanEl?.textContent || '').trim(),
        duration: (durEl?.textContent || '').trim(),
        views: '',
        published: '',
        notInterestedToken: '',
      });
    }

    for (const a of document.querySelectorAll('a[href*="/watch?v="]')) {
      if (a.closest('#mtc-overlay, #ys-overlay, ytd-miniplayer, ytd-playlist-panel-renderer')) continue;
      let id = '';
      try { id = new URL(a.href, ORIGIN).searchParams.get('v') || ''; } catch (_) { continue; }
      if (!validVideoId(id) || byId.has(id)) continue;
      byId.set(id, {
        id,
        title: (a.getAttribute('title') || a.textContent || '').trim(),
        channel: '',
        duration: '',
        views: '',
        published: '',
        notInterestedToken: '',
      });
    }

    if (byId.size < 4) {
      try { scanInitialData(byId); } catch (_) { /* ignore */ }
    }

    return Array.from(byId.values());
  }

  function randomCpn() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => chars[b & 63]).join('');
  }

  async function markWatched(videoId) {
    if (!validVideoId(videoId)) return { ok: false, reason: 'invalid-id' };
    if (!isLoggedIn()) return { ok: false, reason: 'not-logged-in' };

    const res = await fetch(`${ORIGIN}/watch?v=${encodeURIComponent(videoId)}`, { credentials: 'include' });
    if (!res.ok) return { ok: false, reason: 'watch-http-' + res.status };
    const html = await res.text();

    const pbM = html.match(/"videostatsPlaybackUrl":\{"baseUrl":"([^"]+)"/);
    const wtM = html.match(/"videostatsWatchtimeUrl":\{"baseUrl":"([^"]+)"/);
    if (!pbM || !wtM) return { ok: false, reason: 'no-tracking-url' };

    const pbUrl = JSON.parse('"' + pbM[1] + '"');
    const wtUrl = JSON.parse('"' + wtM[1] + '"');
    const lenM = html.match(/"lengthSeconds":"(\d+)"/);
    const dur = Math.max(10, Number(lenM?.[1]) || 60);
    const cpn = randomCpn();
    const cver = encodeURIComponent(String(ytCfg('INNERTUBE_CLIENT_VERSION') || '2.20261206'));
    const common = `&cpn=${cpn}&ver=2&c=WEB&cver=${cver}&fmt=248&el=detailpage&final=1`;

    const r1 = await fetch(`${pbUrl}${common}&rt=0&rtn=0`, { credentials: 'include' });
    if (!r1.ok) return { ok: false, reason: 'pb-http-' + r1.status };
    const r2 = await fetch(`${wtUrl}${common}&st=0&et=${dur}&cmt=${dur}&len=${dur}&rt=5&rtn=5&state=paused`, { credentials: 'include' });
    if (!r2.ok) return { ok: false, reason: 'wt-http-' + r2.status };
    return { ok: true };
  }

  function isChipSelected(chip) {
    if (!chip) return false;
    if (chip.hasAttribute('selected') || chip.getAttribute('aria-selected') === 'true') return true;
    const inner = chip.querySelector('[aria-selected="true"], .iron-selected');
    return !!inner;
  }

  function findHomeChip(mode) {
    const rx = mode === 'all'
      ? /^(alle|all)$/i
      : /^(neu für dich|neu für mich|new to you)$/i;
    const scopes = document.querySelectorAll('ytd-feed-filter-chip-bar-renderer, yt-chip-cloud-renderer');
    const candidates = [];
    for (const scope of scopes) {
      if (scope.closest('#mtc-overlay, #ys-overlay')) continue;
      for (const node of scope.querySelectorAll('yt-chip-cloud-chip-renderer, chip-shape, [role="tab"]')) {
        candidates.push(node);
      }
    }
    for (const node of candidates) {
      const label = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (rx.test(label)) return node;
    }
    return null;
  }

  function getNewToYouState() {
    const chip = findHomeChip('newToYou');
    return { available: !!chip, active: isChipSelected(chip) };
  }

  function selectHomeChip(mode) {
    const chip = findHomeChip(mode === 'all' ? 'all' : 'newToYou');
    if (!chip) return { ok: false, reason: 'chip-not-found', ...getNewToYouState() };
    const clickable = chip.querySelector('button, #chip-container, a') || chip;
    try { clickable.click(); } catch (_) { chip.click(); }
    return { ok: true, mode: mode === 'all' ? 'all' : 'newToYou', active: mode !== 'all' };
  }

  async function handleAction(action, payload) {
    if (action === 'status') {
      return { ok: true, loggedIn: isLoggedIn(), newToYou: getNewToYouState() };
    }
    if (action === 'scan') {
      return { ok: true, loggedIn: isLoggedIn(), newToYou: getNewToYouState(), videos: scanPage() };
    }
    if (action === 'selectChip') {
      return selectHomeChip(payload?.mode);
    }
    if (action === 'like') {
      if (!validVideoId(payload?.videoId)) return { ok: false, reason: 'invalid-id' };
      return innertube('like/like', { target: { videoId: payload.videoId } });
    }
    if (action === 'dislike') {
      if (!validVideoId(payload?.videoId)) return { ok: false, reason: 'invalid-id' };
      return innertube('like/dislike', { target: { videoId: payload.videoId } });
    }
    if (action === 'addToWatchLater') {
      if (!validVideoId(payload?.videoId)) return { ok: false, reason: 'invalid-id' };
      return innertube('browse/edit_playlist', {
        playlistId: 'WL',
        actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: payload.videoId }],
      });
    }
    if (action === 'readWatchLater') {
      return readWatchLater();
    }
    if (action === 'removeFromWatchLater') {
      if (!validVideoId(payload?.videoId)) return { ok: false, reason: 'invalid-id' };
      return innertube('browse/edit_playlist', {
        playlistId: 'WL',
        actions: [{ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: payload.videoId }],
      });
    }
    if (action === 'markWatched') {
      return markWatched(payload?.videoId);
    }
    if (action === 'notInterested') {
      const token = payload?.token;
      if (!token) return { ok: false, reason: 'no-token' };
      return innertube('feedback', {
        feedbackTokens: [token],
        isFeedbackTokenUnencrypted: false,
        shouldMerge: false,
      });
    }
    return { ok: false, reason: 'unknown-action' };
  }

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window || !ev.data || ev.data.channel !== CHANNEL || ev.data.dir !== 'req') return;
    const { reqId, action, payload } = ev.data;
    let res;
    try {
      res = await handleAction(action, payload);
    } catch (e) {
      res = { ok: false, reason: e?.message || 'error' };
    }
    window.postMessage({ channel: CHANNEL, dir: 'res', reqId, res }, ORIGIN);
  });
})();
