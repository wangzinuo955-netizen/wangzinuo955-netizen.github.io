/*
 * Interpreting Lab — per-user cloud accounts
 *
 * Adds phone-OTP sign-in and private, per-account practice data on top of the
 * original static app. The original app stores everything in localStorage under
 * keys like "interpreting-lab:sessions:v1". This layer:
 *   1. Namespaces those keys by the signed-in user id, so different accounts on
 *      the same browser never see each other's data.
 *   2. Mirrors every namespaced key into a single RLS-protected cloud row
 *      (public.user_data), so data follows the account across devices.
 *   3. Gates the app behind a login screen and reloads cloud data on sign-in.
 *
 * The cloud client instance comes from api-shim.js (window.__labCloud) so there
 * is exactly one SDK client and one session for Auth + Database + LLM.
 */
(function () {
  'use strict';

  var PREFIX = 'interpreting-lab:';
  var SUFFIX = ':v1';
  // Data keys the app owns. client-id and admin-token are intentionally excluded.
  var DATA_KEYS = [
    'sessions', 'favorites', 'notebook', 'notes', 'profile',
    'materials:user', 'notes:material', 'materials:platform', 'materials:internal',
    'saved:resources', 'favorites:resources'
  ];
  var LEGACY_PREFIX = '__il_legacy__:';
  var ACTIVE_KEY = '__il_active_uid__';
  var SESSION_KEY = '__il_session_cache__';

  var cloud = window.__labCloud || null;
  var nativeLS = window.localStorage;
  var currentUid = null;
  var currentName = '';
  var appReady = false;
  var syncTimer = null;
  var bootInFlight = false;

  // ---------- helpers ----------
  function qs(id) { return document.getElementById(id); }
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'text') n.textContent = attrs[k];
      else if (k === 'html') n.innerHTML = attrs[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null) n.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }
  function maskPhone(p) {
    p = String(p || '');
    return p.length >= 7 ? p.slice(0, 3) + '****' + p.slice(-4) : p || '我的账号';
  }
  function friendlyError(err) {
    var m = (err && err.message) || '操作失败，请重试';
    if (/invalid|验证码|过期|expired/i.test(m)) return '验证码错误或已过期，请重新获取';
    if (/rate|频繁|too many|429/i.test(m)) return '操作过于频繁，请稍后再试';
    if (/network|fetch|failed to fetch/i.test(m)) return '网络连接失败，请检查网络后重试';
    return m;
  }

  // ---------- namespaced localStorage ----------
  function isDataKey(key) {
    if (typeof key !== 'string' || key.indexOf(PREFIX) !== 0) return false;
    var body = key.slice(PREFIX.length);
    if (body.indexOf(SUFFIX) < 0) return false;
    var name = body.slice(0, body.length - SUFFIX.length);
    return DATA_KEYS.indexOf(name) >= 0;
  }
  function nsKey(key) {
    if (!currentUid || !isDataKey(key)) return key;
    return PREFIX + currentUid + ':' + key.slice(PREFIX.length);
  }
  function installStorageShim() {
    var shim = {
      getItem: function (k) {
        // A signed-in user reading a data key: read their namespace first, then
        // fall back to the legacy (anonymous) value so first login is seamless.
        var nk = nsKey(k);
        var v = nativeLS.getItem(nk);
        if (v != null) return v;
        if (currentUid && isDataKey(k)) {
          var legacy = nativeLS.getItem(LEGACY_PREFIX + k);
          return legacy != null ? legacy : null;
        }
        return nativeLS.getItem(k);
      },
      setItem: function (k, v) {
        var nk = nsKey(k);
        if (currentUid && isDataKey(k)) {
          nativeLS.setItem(nk, String(v));
          scheduleSync();
        } else {
          nativeLS.setItem(k, v);
          if (currentUid) scheduleSync();
        }
      },
      removeItem: function (k) {
        var nk = nsKey(k);
        nativeLS.removeItem(nk);
        nativeLS.removeItem(k);
        if (currentUid) scheduleSync();
      },
      clear: function () { nativeLS.clear(); },
      key: function (i) { return nativeLS.key(i); },
      get length() { return nativeLS.length; }
    };
    try { Object.defineProperty(window, 'localStorage', { value: shim, configurable: true }); }
    catch (e) { /* ignore: very old browsers */ }
  }

  // ---------- cloud data (one JSONB row per user) ----------
  function collectData() {
    // Read this account's namespaced keys, but store them in the cloud row under
    // the ORIGINAL key names so any uid can restore them uniformly.
    var data = {};
    if (!currentUid) return data;
    DATA_KEYS.forEach(function (name) {
      var originalKey = PREFIX + name + SUFFIX;                 // interpreting-lab:sessions:v1
      var namespaced = PREFIX + currentUid + ':' + name + SUFFIX; // interpreting-lab:<uid>:sessions:v1
      var v = nativeLS.getItem(namespaced);
      if (v != null) data[originalKey] = v;
    });
    return data;
  }
  function applyData(data) {
    if (!data || typeof data !== 'object' || !currentUid) return;
    Object.keys(data).forEach(function (k) {
      // Cloud keys are original names; map into this account's namespace.
      if (isDataKey(k)) nativeLS.setItem(nsKey(k), String(data[k]));
    });
  }
  function scheduleSync() {
    if (!currentUid || !cloud || !cloud.database) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(pushData, 900);
  }
  var hasRemoteRow = false;
  function pushData() {
    if (!currentUid || !cloud || !cloud.database) return;
    var data = collectData();
    var payload = { owner_name: currentName || null, data: data, updated_at: new Date().toISOString() };
    // owner_id is deliberately omitted: DEFAULT auth.uid() fills it and RLS
    // enforces it server-side. Insert first for a brand-new account, update after.
    var q = hasRemoteRow
      ? cloud.database.from('user_data').update(payload).eq('owner_id', currentUid)
      : cloud.database.from('user_data').insert(payload);
    return q.then(function (r) {
      if (r && r.error) {
        console.warn('[user-cloud] sync failed', r.error.code || r.error.message);
        return;
      }
      hasRemoteRow = true;
    });
  }
  function pullData() {
    if (!currentUid || !cloud || !cloud.database) return Promise.resolve();
    return cloud.database.from('user_data').select('data, owner_name')
      .eq('owner_id', currentUid).maybeSingle().then(function (r) {
        if (r && r.error) { console.warn('[user-cloud] pull failed', r.error.code || r.error.message); return; }
        if (r && r.data) {
          hasRemoteRow = true;
          applyData(r.data.data);
        } else {
          hasRemoteRow = false;
        }
      });
  }

  // ---------- UI ----------
  var overlay = null;
  function buildOverlay() {
    if (overlay) return overlay;
    var css = el('style', { text: [
      '#il-auth-mask{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;',
      'background:linear-gradient(135deg,#f7f3f0 0%,#ebe2dd 100%);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#2a2320}',
      '.il-auth-card{width:min(420px,92vw);background:#fff;border-radius:18px;box-shadow:0 24px 70px rgba(60,30,20,.16);padding:38px 34px 32px;box-sizing:border-box}',
      '.il-auth-mark{font-family:Georgia,serif;font-size:12px;letter-spacing:.22em;color:#9c5a5a;margin-bottom:6px}',
      '.il-auth-card h1{font-family:Georgia,serif;font-size:26px;margin:0 0 8px;color:#4a1d24}',
      '.il-auth-card p.il-sub{font-size:13px;line-height:1.7;color:#7d746f;margin:0 0 26px}',
      '.il-auth-card label{display:block;font-size:12px;color:#6a605b;margin:16px 0 7px}',
      '.il-auth-card input{width:100%;box-sizing:border-box;padding:12px 14px;border:1px solid #e2d9d3;border-radius:10px;font-size:15px;outline:none;background:#fdfbfa;color:#2a2320}',
      '.il-auth-card input:focus{border-color:#9c5a5a;background:#fff}',
      '.il-auth-row{display:flex;gap:9px}',
      '.il-auth-row input{flex:1;min-width:0}',
      '.il-btn{border:0;border-radius:10px;padding:12px 14px;font-size:14px;cursor:pointer;white-space:nowrap;font-weight:600}',
      '.il-btn-code{background:#f3e9e6;color:#8a3b3b}',
      '.il-btn-code:disabled{opacity:.5;cursor:default}',
      '.il-btn-main{width:100%;margin-top:24px;background:#4a1d24;color:#fff;padding:13px;font-size:15px}',
      '.il-btn-main:disabled{opacity:.6;cursor:default}',
      '.il-auth-msg{font-size:12.5px;min-height:20px;margin-top:12px;line-height:1.5}',
      '.il-auth-msg.err{color:#b23b3b}',
      '.il-auth-msg.ok{color:#2f7a4f}',
      '.il-auth-hint{font-size:11.5px;color:#a19791;margin-top:18px;text-align:center;line-height:1.6}',
      '#il-user-bar{position:fixed;top:16px;right:18px;z-index:2147482000;display:flex;align-items:center;gap:10px;',
      'background:rgba(255,255,255,.94);border:1px solid #e6ddd7;border-radius:24px;padding:6px 8px 6px 14px;',
      'box-shadow:0 6px 20px rgba(60,30,20,.1);font-size:12.5px;color:#4a3f3a}',
      '#il-user-bar .il-avatar{width:26px;height:26px;border-radius:50%;background:#7b1f2e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700}',
      '#il-user-bar button{border:0;background:#f3e9e6;color:#8a3b3b;border-radius:16px;padding:5px 11px;font-size:12px;cursor:pointer}'
    ].join('') });
    document.head.appendChild(css);

    var phone = el('input', { id: 'il-phone', type: 'tel', inputmode: 'numeric', maxlength: '11', placeholder: '11 位手机号' });
    var code = el('input', { id: 'il-code', inputmode: 'numeric', maxlength: '6', placeholder: '短信验证码' });
    var sendBtn = el('button', { id: 'il-send', class: 'il-btn il-btn-code', type: 'button', text: '获取验证码', onclick: sendCode });
    var loginBtn = el('button', { id: 'il-login', class: 'il-btn il-btn-main', type: 'button', text: '登录 / 注册', onclick: doLogin });
    var msg = el('div', { id: 'il-msg', class: 'il-auth-msg' });
    var card = el('div', { class: 'il-auth-card' }, [
      el('div', { class: 'il-auth-mark', text: 'INTERPRETING LAB' }),
      el('h1', { text: '欢迎回来' }),
      el('p', { class: 'il-sub', text: '登录后可保存你自己的练习记录、笔记和收藏。换一台设备登录，数据也会跟着走；别人看不到你的内容。' }),
      el('label', { text: '手机号' }), phone,
      el('label', { text: '验证码' }),
      el('div', { class: 'il-auth-row' }, [code, sendBtn]),
      loginBtn, msg,
      el('div', { class: 'il-auth-hint', text: '首次登录即自动注册 · 无需密码 · 验证码免费' })
    ]);
    overlay = el('div', { id: 'il-auth-mask' }, [card]);
    document.body.appendChild(overlay);
    code.addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
    return overlay;
  }
  function setMsg(text, kind) {
    var m = qs('il-msg'); if (!m) return;
    m.textContent = text || '';
    m.className = 'il-auth-msg' + (kind ? ' ' + kind : '');
  }
  function showLogin() {
    buildOverlay();
    overlay.style.display = 'flex';
    var bar = qs('il-user-bar'); if (bar) bar.remove();
  }
  function hideLogin() {
    if (overlay) overlay.style.display = 'none';
    showUserBar();
  }
  function showUserBar() {
    var bar = qs('il-user-bar');
    if (!bar) {
      bar = el('div', { id: 'il-user-bar' }, [
        el('span', { class: 'il-avatar', id: 'il-avatar', text: '我' }),
        el('span', { id: 'il-user-label', text: '' }),
        el('button', { type: 'button', id: 'il-logout', text: '退出', onclick: doLogout })
      ]);
      document.body.appendChild(bar);
    }
    qs('il-user-label').textContent = currentName || '我的账号';
    qs('il-avatar').textContent = (currentName || '我').slice(0, 1);
  }

  // ---------- auth actions ----------
  var pending = null;
  function sendCode() {
    if (!cloud || !cloud.auth) { setMsg('账号功能未就绪，请刷新页面重试', 'err'); return; }
    var phone = (qs('il-phone').value || '').trim();
    if (!/^1\d{10}$/.test(phone)) { setMsg('请输入正确的 11 位手机号', 'err'); return; }
    var btn = qs('il-send'); btn.disabled = true;
    setMsg('正在发送验证码…');
    cloud.auth.sendOtp({ phone: phone }).then(function (res) {
      if (res && res.error) { setMsg(friendlyError(res.error), 'err'); btn.disabled = false; return; }
      pending = { phone: phone, verificationId: res.data.verificationId, isExistingUser: res.data.isExistingUser };
      setMsg('验证码已发送，请查收短信', 'ok');
      var n = 60; btn.textContent = n + 's 后重发';
      var t = setInterval(function () {
        n--;
        if (n <= 0) { clearInterval(t); btn.disabled = false; btn.textContent = '重新获取'; }
        else btn.textContent = n + 's 后重发';
      }, 1000);
    }).catch(function (e) { setMsg(friendlyError(e), 'err'); btn.disabled = false; });
  }
  function doLogin() {
    if (!pending) { setMsg('请先获取验证码', 'err'); return; }
    var code = (qs('il-code').value || '').trim();
    if (!code) { setMsg('请输入验证码', 'err'); return; }
    var btn = qs('il-login'); btn.disabled = true;
    setMsg('正在登录…');
    cloud.auth.verifyOtp({
      phone: pending.phone, verificationId: pending.verificationId,
      isExistingUser: pending.isExistingUser, token: code
    }).then(function (res) {
      if (res && res.error) { setMsg(friendlyError(res.error), 'err'); btn.disabled = false; return; }
      var user = res && res.data && (res.data.user || (res.data.session && res.data.session.user));
      return enterApp(user || (res && res.data));
    }).catch(function (e) { setMsg(friendlyError(e), 'err'); btn.disabled = false; });
  }
  function doLogout() {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    pushData();
    cloud.auth.signOut().finally(function () {
      currentUid = null; currentName = ''; pending = null; hasRemoteRow = false;
      nativeLS.removeItem(ACTIVE_KEY);
      appReload(); // reload so the app re-renders with anonymous storage
    });
  }

  // ---------- session bootstrap ----------
  function enterApp(user) {
    if (!user || !user.id) { setMsg('登录信息异常，请重试', 'err'); return; }
    var prevUid = currentUid;
    currentUid = user.id;
    currentName = user.name || maskPhone(user.phone);
    nativeLS.setItem(ACTIVE_KEY, currentUid);
    // Load this account's private data before revealing the app.
    return pullData().then(function () {
      pending = null;
      // Always reload on fresh login so React re-reads localStorage under the
      // signed-in namespace (React already mounted while showing login).
      appReload();
    }).catch(function () { appReload(); });
  }
  function appReload() {
    // Force the React app to re-read localStorage under the new namespace.
    try { location.reload(); } catch (e) {}
  }
  function loadReactApp() {
    // Load the React bundle only AFTER the session is restored, so the first
    // render already sees the correct (namespaced) localStorage values.
    if (qs('__il_app_script')) return;
    var s = document.createElement('script');
    s.id = '__il_app_script';
    s.type = 'module';
    s.crossOrigin = 'anonymous';
    s.src = '/assets/index-A5qBkyiS.js';
    document.body.appendChild(s);
  }
  function cleanStaleSession() {
    // The SDK caches a login credential in localStorage. If that credential is
    // stale/invalid, every LLM + DB call first tries to refresh it and gets a
    // 401 invalid_grant ("账号已退出"), which stalls AI review ("一直转圈").
    // When there is no deliberate login, wipe any leftover credential so the
    // keyless AI review runs on a clean anonymous channel.
    try {
      if (cloud && cloud.auth && typeof cloud.auth.signOut === 'function') {
        return Promise.resolve(cloud.auth.signOut()).catch(function () {});
      }
    } catch (e) {}
    return Promise.resolve();
  }
  function restore() {
    if (!cloud || !cloud.auth) { showLogin(); loadReactApp(); return; }
    // No deliberate login recorded (fresh visitor / Demo Mode / signed out):
    // do NOT call getSession() at all — that would try to refresh a possibly
    // stale SDK credential and fire a 401. Just clean it and show the app.
    if (!nativeLS.getItem(ACTIVE_KEY)) {
      cleanStaleSession();
      showLogin();
      loadReactApp();
      return;
    }
    if (bootInFlight) return;
    bootInFlight = true;
    cloud.auth.getSession().then(function (res) {
      var session = res && res.data && (res.data.session || res.data);
      var user = session && (session.user || session);
      if (user && user.id) {
        currentUid = user.id;
        currentName = user.name || maskPhone(user.phone);
        return pullData().then(function () {
          appReady = true;
          hideLogin();
        }).then(function () { return null; });
      }
      // Recorded login but session invalid: clear the stale marker + credential.
      nativeLS.removeItem(ACTIVE_KEY);
      return cleanStaleSession();
    }).catch(function () {
      nativeLS.removeItem(ACTIVE_KEY);
      return cleanStaleSession();
    }).then(function () {
      showLogin();
    }).finally(function () {
      bootInFlight = false;
      loadReactApp();
    });
  }

  // Install storage shim immediately so the app (loaded as a module afterwards)
  // uses namespaced keys from its very first render.
  installStorageShim();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', restore);
  else restore();
})();
