/* Live social stats for the Facebook / Instagram / TikTok cards.
 *
 * Primary source (auto-update): Firestore document socialStats/current in
 * project answersheet2026, read through the public REST endpoint - the same
 * keyless pattern the maintenance check in index.html already uses. A
 * scheduled writer (separate change) refreshes that document from the
 * official platform APIs; this file only reads it. Until the writer, its
 * tokens and the Firestore rule allowing public read of socialStats/current
 * are live, the read fails (403/404) and nothing changes on the page.
 *
 * Fallbacks, in order, per platform:
 *   1. the verified static snapshot baked into index.html, then
 *   2. the older best-effort browser scrape through public CORS relays.
 *      That scrape is fragile - as of 20 Dec 2026 every relay it uses is
 *      down or key-gated (allorigins 500/timeout, codetabs 521,
 *      corsproxy.io 403) - so it normally fails open and the snapshot
 *      stays. It is kept only as a last resort and never overrides
 *      Firestore data.
 *
 * Safety rules: a platform only replaces its snapshot when its status is
 * "ok", its data is fresh (updated within 7 days, not future-dated), and
 * each individual value is valid. Missing, stale, partial or invalid data
 * never blanks a card and never shows a false zero. All platform text is
 * rendered with textContent, never innerHTML. No secret or token lives in
 * this file.
 */
(function () {
  'use strict';

  var FIRESTORE_URL = 'https://firestore.googleapis.com/v1/projects/answersheet2026/databases/(default)/documents/socialStats/current';
  var STALE_MS = 7 * 24 * 60 * 60 * 1000; /* older than this: keep snapshot */
  var FUTURE_SKEW_MS = 60 * 60 * 1000;    /* tolerate small clock skew only */

  /* ---------- Firestore REST typed-value decoding ---------- */
  function decodeValue(v) {
    if (!v || typeof v !== 'object') return null;
    if ('nullValue' in v) return null;
    if ('stringValue' in v) return v.stringValue;
    if ('booleanValue' in v) return v.booleanValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('timestampValue' in v) return v.timestampValue;
    if ('mapValue' in v) return decodeFields((v.mapValue && v.mapValue.fields) || {});
    if ('arrayValue' in v) {
      var values = (v.arrayValue && v.arrayValue.values) || [];
      return values.map(decodeValue);
    }
    return null;
  }
  function decodeFields(fields) {
    var out = {};
    if (!fields || typeof fields !== 'object') return out;
    Object.keys(fields).forEach(function (k) { out[k] = decodeValue(fields[k]); });
    return out;
  }
  function decodeDocument(json) {
    if (!json || typeof json !== 'object' || !json.fields) return null;
    return decodeFields(json.fields);
  }

  /* ---------- value validation ---------- */
  /* Counts must be real finite numbers. Followers/videos/likes must also be
     positive: a 0 there is a broken read, not a real count, and must not
     replace the verified snapshot. Recent-activity counts and Instagram
     "following" may legitimately be 0. */
  function validCount(v, min) {
    if (typeof v !== 'number' || !isFinite(v) || v < min) return null;
    return Math.floor(v);
  }
  /* Epoch milliseconds (number) or an ISO date string; anything else null. */
  function validTime(v) {
    var ms = null;
    if (typeof v === 'number' && isFinite(v) && v > 0) ms = v;
    else if (typeof v === 'string' && v) {
      var parsed = Date.parse(v);
      if (isFinite(parsed) && parsed > 0) ms = parsed;
    }
    return ms;
  }
  function cleanText(v, max) {
    if (typeof v !== 'string') return null;
    var t = v.replace(/\s+/g, ' ').trim();
    if (!t) return null;
    if (t.length > max) t = t.slice(0, max - 1).trim() + '…';
    return t;
  }
  /* Only https links on the platform's own domain may reach the page. */
  function validUrl(v, hostSuffix) {
    if (typeof v !== 'string' || !v) return null;
    try {
      var u = new URL(v);
      if (u.protocol !== 'https:') return null;
      if (u.hostname !== hostSuffix && u.hostname.slice(-(hostSuffix.length + 1)) !== '.' + hostSuffix) return null;
      return u.href;
    } catch (e) { return null; }
  }
  function formatDate(ms) {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));
  }

  /* ---------- turn a decoded document into a safe update plan ---------- */
  function freshPlatform(p, topUpdatedAt, now) {
    if (!p || typeof p !== 'object' || p.status !== 'ok') return null;
    var updatedAt = validTime(p.updatedAt);
    if (updatedAt === null) updatedAt = validTime(topUpdatedAt);
    if (updatedAt === null) return null;                 /* freshness unknown */
    if (updatedAt > now + FUTURE_SKEW_MS) return null;   /* future-dated */
    if (now - updatedAt > STALE_MS) return null;         /* stale */
    return updatedAt;
  }
  function planPost(item) {
    if (!item || typeof item !== 'object') return null;
    var url = validUrl(item.url, 'facebook.com');
    if (!url) return null;
    return {
      id: cleanText(item.id, 120),
      message: cleanText(item.message, 160),
      createdAt: validTime(item.createdAt),
      url: url
    };
  }
  function planUpdate(doc, now) {
    var plan = { facebook: null, instagram: null, tiktok: null };
    if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1) return plan;
    var platforms = (doc.platforms && typeof doc.platforms === 'object') ? doc.platforms : {};

    var fbAt = freshPlatform(platforms.facebook, doc.updatedAt, now);
    if (fbAt !== null) {
      var fb = platforms.facebook;
      var posts = [];
      if (Array.isArray(fb.posts)) {
        fb.posts.forEach(function (item) {
          var post = planPost(item);
          if (post && posts.length < 9) posts.push(post);
        });
      }
      var latest = planPost(fb.latestPost);
      if (latest && !posts.some(function (p) { return p.url === latest.url; })) {
        posts = [latest].concat(posts).slice(0, 9);
      }
      plan.facebook = {
        updatedAt: fbAt,
        followers: validCount(fb.followers, 1),
        recentPostsCount: validCount(fb.recentPostsCount, 0),
        recentReelsCount: validCount(fb.recentReelsCount, 0),
        recentReelsLikes: validCount(fb.recentReelsLikes, 0),
        posts: posts,
        latestPost: latest
      };
    }

    var igAt = freshPlatform(platforms.instagram, doc.updatedAt, now);
    if (igAt !== null) {
      var ig = platforms.instagram;
      var media = (ig.latestMedia && typeof ig.latestMedia === 'object') ? ig.latestMedia : null;
      plan.instagram = {
        updatedAt: igAt,
        followers: validCount(ig.followers, 1),
        following: validCount(ig.following, 0),
        latestMedia: media ? {
          caption: cleanText(media.caption, 140),
          createdAt: validTime(media.createdAt),
          url: validUrl(media.url, 'instagram.com')
        } : null
      };
    }

    var ttAt = freshPlatform(platforms.tiktok, doc.updatedAt, now);
    if (ttAt !== null) {
      var tt = platforms.tiktok;
      plan.tiktok = {
        updatedAt: ttAt,
        followers: validCount(tt.followers, 1),
        videos: validCount(tt.videos, 1),
        likes: validCount(tt.likes, 1)
      };
    }
    return plan;
  }

  /* ---------- DOM application (textContent only: XSS-safe) ---------- */
  function setNum(el, num) {
    if (!el || typeof num !== 'number' || !isFinite(num) || num < 0) return false;
    if (el._c) { el._c.n = num; el._c.c = num >= 1000; }
    el.textContent = num.toLocaleString('en-US');
    return true;
  }
  function setNote(el, updatedAt) {
    if (!el) return;
    el.textContent = 'Updated ' + formatDate(updatedAt);
    if (el.style) el.style.display = '';
  }
  function buildPostNode(documentRef, post) {
    var a = documentRef.createElement('a');
    a.className = 'post';
    a.href = post.url;
    a.target = '_blank';
    a.rel = 'noopener';
    var small = documentRef.createElement('small');
    small.textContent = post.createdAt ? formatDate(post.createdAt) : 'Facebook post';
    var p = documentRef.createElement('p');
    p.textContent = post.message || 'View the latest post on Facebook';
    var em = documentRef.createElement('em');
    em.textContent = 'View on Facebook';
    a.appendChild(small);
    a.appendChild(p);
    a.appendChild(em);
    return a;
  }
  function applyPlan(plan, documentRef) {
    var applied = { facebook: false, instagram: false, tiktok: false };
    if (!plan || !documentRef) return applied;
    var byId = function (id) { return documentRef.getElementById(id); };

    if (plan.facebook) {
      var fb = plan.facebook;
      var changed = false;
      changed = setNum(byId('fb-followers'), fb.followers) || changed;
      changed = setNum(byId('fb-recent-posts'), fb.recentPostsCount) || changed;
      changed = setNum(byId('fb-recent-reels'), fb.recentReelsCount) || changed;
      changed = setNum(byId('fb-reels-likes'), fb.recentReelsLikes) || changed;
      var box = byId('fb-posts');
      if (box && fb.posts.length) {
        while (box.firstChild) box.removeChild(box.firstChild);
        fb.posts.forEach(function (post) { box.appendChild(buildPostNode(documentRef, post)); });
        changed = true;
      }
      if (changed) { setNote(byId('fb-note'), fb.updatedAt); applied.facebook = true; }
    }

    if (plan.instagram) {
      var ig = plan.instagram;
      var igChanged = false;
      igChanged = setNum(byId('ig-followers'), ig.followers) || igChanged;
      igChanged = setNum(byId('ig-following'), ig.following) || igChanged;
      if (ig.latestMedia && (ig.latestMedia.caption || ig.latestMedia.createdAt)) {
        var latestEl = byId('ig-latest');
        if (latestEl) {
          var text = 'Latest post' + (ig.latestMedia.caption ? ': ' + ig.latestMedia.caption : '');
          if (ig.latestMedia.createdAt) text += ' · ' + formatDate(ig.latestMedia.createdAt);
          latestEl.textContent = text;
          igChanged = true;
        }
      }
      if (ig.latestMedia && ig.latestMedia.url) {
        var viewBtn = byId('ig-view-post');
        if (viewBtn) { viewBtn.href = ig.latestMedia.url; igChanged = true; }
      }
      if (igChanged) { setNote(byId('ig-note'), ig.updatedAt); applied.instagram = true; }
    }

    if (plan.tiktok) {
      var tt = plan.tiktok;
      var ttChanged = false;
      ttChanged = setNum(byId('tt-followers'), tt.followers) || ttChanged;
      ttChanged = setNum(byId('tt-videos'), tt.videos) || ttChanged;
      ttChanged = setNum(byId('tt-likes'), tt.likes) || ttChanged;
      if (ttChanged) { setNote(byId('tt-note'), tt.updatedAt); applied.tiktok = true; }
    }
    return applied;
  }

  /* ---------- Firestore read: every failure keeps the snapshot ---------- */
  function loadPlan(fetchFn, now) {
    var ctrl = null, timer = null;
    try { ctrl = new AbortController(); timer = setTimeout(function () { ctrl.abort(); }, 6000); } catch (e) { ctrl = null; }
    var options = { cache: 'no-store' };
    if (ctrl) options.signal = ctrl.signal;
    return fetchFn(FIRESTORE_URL, options).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r || !r.ok) return null; /* 403 rules / 404 absent: ships dark */
      return r.json();
    }).then(function (json) {
      if (!json) return null;
      return planUpdate(decodeDocument(json), now);
    }).catch(function () {
      if (timer) clearTimeout(timer);
      return null;
    });
  }

  /* ---------- legacy relay scrape (fragile, fail-open, last resort) ---------- */
  var RELAYS = [
    function (u) { return 'https://api.allorigins.win/get?url=' + encodeURIComponent(u); },
    function (u) { return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u); },
    function (u) { return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(u); },
    function (u) { return 'https://api.corsproxy.io/?url=' + encodeURIComponent(u); }
  ];
  function fetchText(url, done) {
    var i = 0;
    function next() {
      if (i >= RELAYS.length) return done(null);
      var ctrl = null, timer = null;
      try { ctrl = new AbortController(); timer = setTimeout(function () { ctrl.abort(); }, 9000); } catch (e) { ctrl = null; }
      fetch(RELAYS[i++](url), ctrl ? { signal: ctrl.signal } : {}).then(function (r) {
        if (timer) clearTimeout(timer);
        if (!r.ok) return next();
        var ct = (r.headers.get('content-type') || '').toLowerCase();
        if (ct.indexOf('application/json') !== -1) {
          return r.json().then(function (j) {
            var t = (j && (j.contents || j.data)) || '';
            if (t) return done(t);
            next();
          }).catch(next);
        }
        return r.text().then(function (t) { if (t) done(t); else next(); }).catch(next);
      }).catch(function () { if (timer) clearTimeout(timer); next(); });
    }
    next();
  }
  function setLiveText(el, text) {
    if (!el || !text) return;
    el._d = 1; /* count-up would animate back to the snapshot; keep the live value */
    el.textContent = text;
  }
  function refreshFacebookRelay() {
    var url = 'https://www.facebook.com/plugins/page.php?href=' + encodeURIComponent('https://www.facebook.com/sandaruwanpereralk') + '&tabs=timeline&width=500&height=600&small_header=false&adapt_container_width=true&hide_cover=false&show_facepile=false';
    fetchText(url, function (t) {
      if (!t) return;
      var m = /followerCountFormatted"\s*:\s*"([^"]+)"/.exec(t);
      if (m && /^[\d.,]+[KMB]?$/i.test(m[1].trim())) {
        setLiveText(document.getElementById('fb-followers'), m[1].trim());
      }
    });
  }
  function refreshTikTokRelay() {
    fetchText('https://www.tiktok.com/@dr.sadaruwanperera', function (t) {
      if (!t) return;
      var f = /"followerCount":\s*(\d+)/.exec(t);
      var v = /"videoCount":\s*(\d+)/.exec(t);
      var h = /"heartCount":\s*(\d+)/.exec(t);
      if (f && +f[1] > 0) setNum(document.getElementById('tt-followers'), parseInt(f[1], 10));
      if (v && +v[1] > 0) setNum(document.getElementById('tt-videos'), parseInt(v[1], 10));
      if (h && +h[1] > 0) setNum(document.getElementById('tt-likes'), parseInt(h[1], 10));
    });
  }
  function refreshInstagramRelay() {
    /* Instagram serves a login-walled page with no public follower data;
       this attempt fails open and the verified snapshot stays. */
    fetchText('https://www.instagram.com/dr.sandaruwan', function (t) {
      if (!t) return;
      var m = /edge_followed_by"?\s*:\s*\{\s*"count":\s*(\d+)/.exec(t) || /"follower_count":\s*(\d+)/.exec(t);
      if (m && +m[1] > 0) {
        setNum(document.getElementById('ig-followers'), parseInt(m[1], 10));
        var note = document.getElementById('ig-note');
        if (note) note.textContent = 'Counts live from Instagram';
      }
    });
  }

  /* Platforms Firestore has supplied are never overwritten by the scrape. */
  var firestoreApplied = { facebook: false, instagram: false, tiktok: false };
  function refresh() {
    loadPlan(fetch, Date.now()).then(function (plan) {
      if (plan) {
        var applied = applyPlan(plan, document);
        Object.keys(applied).forEach(function (k) { if (applied[k]) firestoreApplied[k] = true; });
      }
      if (!firestoreApplied.facebook) refreshFacebookRelay();
      if (!firestoreApplied.tiktok) refreshTikTokRelay();
      if (!firestoreApplied.instagram) refreshInstagramRelay();
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      FIRESTORE_URL: FIRESTORE_URL,
      decodeDocument: decodeDocument,
      planUpdate: planUpdate,
      applyPlan: applyPlan,
      loadPlan: loadPlan
    };
  }
  if (typeof document !== 'undefined' && typeof fetch === 'function') {
    refresh();
    setInterval(refresh, 300000);
  }
})();
