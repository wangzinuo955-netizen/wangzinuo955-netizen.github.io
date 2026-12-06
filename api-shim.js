/*
 * Interpreting Lab — API compatibility layer
 *
 * The original site was deployed to GitHub Pages (static files only), while its
 * front end called same-origin /api/* endpoints. Those endpoints never existed
 * on the deployed host, so every AI review failed. This shim implements the
 * /api/* contract in the browser and routes AI reviews through the keyless
 * WorkBuddy Cloud LLM SDK, with timeout + one automatic retry.
 */
(function () {
  'use strict';

  var CFG = {
    endpoint: 'https://interpreting-lab.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_NNzU2WYTswYPlOnn0Vp373_BBh7eBncaBSMcQZRK0YJwryCrRNyusNb'
  };

  var SDK = window.WorkBuddyCloud;
  var cloud = null;
  try {
    if (SDK && typeof SDK.createWorkBuddyCloud === 'function') {
      cloud = SDK.createWorkBuddyCloud({
        endpoint: CFG.endpoint,
        oauthRelayBaseUrl: CFG.oauthRelayBaseUrl,
        publishableKey: CFG.publishableKey
      });
    }
  } catch (e) {
    console.warn('[interpreting-lab] AI client init failed:', e);
  }
  // Share the single initialized cloud client with the user-account layer.
  window.__labCloud = cloud;

  var cachedModel = null;
  var modelPromise = null;

  function getModel() {
    if (cachedModel) return Promise.resolve(cachedModel);
    if (!cloud) return Promise.reject(new Error('AI 能力未加载，请刷新页面后重试。'));
    if (!modelPromise) {
      modelPromise = Promise.resolve(cloud.llm.models.list()).then(function (models) {
        if (!Array.isArray(models) || !models.length) {
          throw new Error('当前没有可用的 AI 模型，请稍后再试。');
        }
        var available = models.filter(function (m) { return m && m.disabled !== true; });
        if (!available.length) throw new Error('当前没有可用的 AI 模型，请稍后再试。');
        cachedModel = available[0].id;
        return cachedModel;
      }).catch(function (err) {
        modelPromise = null;
        throw err;
      });
    }
    return modelPromise;
  }

  function json(data, status) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function clampScore(value) {
    if (typeof value !== 'number' || !isFinite(value)) return null;
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  function safeText(value, max) {
    var text = typeof value === 'string' ? value : '';
    if (max && text.length > max) return text.slice(0, max) + '\n…（内容过长，已截断）';
    return text;
  }

  var SYSTEM_PROMPT = [
    'You are a professional interpreting-assessment expert. You evaluate a student\'s interpreting transcript fairly and constructively.',
    'You MUST reply with a single JSON object and nothing else. No markdown fences, no commentary.',
    'The JSON object MUST have exactly these keys:',
    '{"scores":{"accuracy":number|null,"completeness":number|null,"terminology":number|null,"fluency":number|null,"logic":number|null},',
    '"overall":number,"summary":string,"strengths":string[],"limitations":string[],',
    '"mistranslations":string[],"omissions":string[],"additions":string[],',
    '"terminologyReview":[{"originalTerm":string,"recommendedTranslation":string,"userVersion":string,"evaluation":string}],',
    '"optimizedInterpretation":string,"disclaimer":string}',
    'All scores are integers 0-100. If the original speech or the reference translation is not provided, set accuracy, completeness and terminology to null.',
    'Write all explanatory text in Simplified Chinese. Be specific, cite short excerpts from the transcript when useful, and never invent facts.'
  ].join('\n');

  function buildReviewPrompt(body) {
    var original = safeText(body.original, 12000);
    var reference = safeText(body.reference, 12000);
    var transcript = safeText(body.userTranscript, 12000);
    return [
      'Direction: ' + (body.direction || 'en-zh'),
      'Material title: ' + safeText(body.title || 'Untitled', 200),
      '',
      '=== Original speech (may be empty) ===',
      original || '(not provided)',
      '',
      '=== Reference translation (may be empty) ===',
      reference || '(not provided)',
      '',
      '=== Student interpreting transcript ===',
      transcript || '(empty)',
      '',
      'Evaluate the transcript above. Return the JSON object exactly as specified.'
    ].join('\n');
  }

  function stripJsonFence(text) {
    var out = String(text || '').trim();
    out = out.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var first = out.indexOf('{');
    var last = out.lastIndexOf('}');
    if (first >= 0 && last > first) out = out.slice(first, last + 1);
    return out;
  }

  function callLLM(system, user, timeoutMs) {
    var lastError = null;
    var attempts = 2;
    for (var attempt = 0; attempt < attempts; attempt++) {
      var controller = new AbortController();
      var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 90000);
      var text = '';
      try {
        var model = null;
        // getModel is async, so resolve it inside the async IIFE below.
        return (async function () {
          model = await getModel();
          var stream = cloud.llm.chat.completions.create({
            model: model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user }
            ],
            stream: true,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            signal: controller.signal
          });
          for await (var chunk of stream) {
            var delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
            if (delta && delta.content) text += delta.content;
          }
          clearTimeout(timer);
          var parsed = JSON.parse(stripJsonFence(text));
          parsed.model = model;
          return parsed;
        })().catch(function (err) {
          clearTimeout(timer);
          lastError = err;
          var code = err && err.error && err.error.code;
          var status = err && err.status || (err && err.error && err.error.status);
          // A stale cached login credential makes the SDK return 401
          // invalid_grant. Wipe it so the keyless LLM path is used, then retry.
          var isAuth = status === 401 || (typeof code === 'string' && /unauthenticated|invalid_grant|auth_/i.test(code));
          if (isAuth && cloud && cloud.auth && typeof cloud.auth.signOut === 'function') {
            try { Promise.resolve(cloud.auth.signOut()).catch(function () {}); } catch (e) {}
            if (attempt === 0) return callLLM(system, user, timeoutMs);
          }
          // Parameter failures will not succeed on retry.
          if (typeof code === 'string' && /^request_/.test(code)) throw err;
          if (attempt === attempts - 1) throw err;
          return callLLM(system, user, timeoutMs);
        });
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
      }
    }
    return Promise.reject(lastError || new Error('AI 调用失败。'));
  }

  function friendlyError(err) {
    var code = err && err.error && err.error.code;
    var status = err && err.status || (err && err.error && err.error.status);
    var message = err && err.message ? String(err.message) : '';
    if (status === 401 || (typeof code === 'string' && /unauthenticated|invalid_grant/i.test(code))) {
      return '登录状态已失效，请刷新页面后重试（AI 复盘可直接使用）。';
    }
    if (code === 'quota_rate_limited') return 'AI 请求过于频繁，请稍后再试。';
    if (typeof code === 'string' && code.indexOf('quota_') === 0) return 'AI 额度已用完，请稍后再试。';
    if (typeof code === 'string' && /^(gateway_|model_)/.test(code)) return 'AI 服务暂时不可用，请点击重试。';
    if (code === 'gateway_stream_interrupted') return 'AI 生成中断，请点击重试。';
    if (typeof code === 'string' && code.indexOf('auth_') === 0) return 'AI 连接验证失败，请刷新页面重试。';
    return message || 'AI 复盘失败，请重试。';
  }

  // --- Endpoint handlers -------------------------------------------------

  var STATUS = {
    sttConfigured: false,
    sttProvider: 'none',
    sttModel: '',
    llmConfigured: true,
    llmProvider: 'WorkBuddy AI',
    llmModel: 'auto',
    budget: { usedCny: 0, limitCny: 30, remainingCny: 30 },
    maxUploadMB: 25
  };

  function handleStatus() {
    return Promise.resolve(json(STATUS));
  }

  function handleUsage() {
    return Promise.resolve(json({ budget: STATUS.budget }));
  }

  function handleTest() {
    return getModel().then(function () {
      return json({
        stt: 'not-configured',
        llm: 'configured',
        message: 'AI 已连接（语音转写需手动导入转写稿）',
        testedAt: new Date().toISOString()
      });
    }).catch(function (err) {
      return json({ stt: 'not-configured', llm: 'error', message: friendlyError(err), testedAt: new Date().toISOString() });
    });
  }

  function handleReview(init) {
    var body = {};
    try { body = JSON.parse(init && init.body ? init.body : '{}'); } catch (e) { body = {}; }
    return callLLM(SYSTEM_PROMPT, buildReviewPrompt(body), 120000).then(function (result) {
      var scores = result && typeof result.scores === 'object' && result.scores ? result.scores : {};
      var normalized = {
        accuracy: clampScore(scores.accuracy),
        completeness: clampScore(scores.completeness),
        terminology: clampScore(scores.terminology),
        fluency: clampScore(scores.fluency),
        logic: clampScore(scores.logic)
      };
      var hasReference = !!(body.original && body.reference);
      var overall = clampScore(result.overall);
      if (overall === null) {
        var values = Object.keys(normalized).map(function (k) { return normalized[k]; })
          .filter(function (v) { return typeof v === 'number'; });
        overall = values.length
          ? Math.round(values.reduce(function (a, b) { return a + b; }, 0) / values.length)
          : null;
      }
      return json({
        scores: normalized,
        basis: hasReference ? 'full-reference' : 'text-only',
        overall: overall,
        summary: typeof result.summary === 'string' ? result.summary : '',
        strengths: asArray(result.strengths),
        limitations: asArray(result.limitations),
        improvements: asArray(result.improvements),
        mistranslations: asArray(result.mistranslations),
        omissions: asArray(result.omissions),
        additions: asArray(result.additions),
        keyTerminology: asArray(result.keyTerminology),
        missedTerms: asArray(result.missedTerms),
        terminologyReview: asArray(result.terminologyReview),
        segmentResults: asArray(result.segmentResults),
        suggestedImprovements: asArray(result.improvements),
        optimizedInterpretation: typeof result.optimizedInterpretation === 'string' ? result.optimizedInterpretation : '',
        disclaimer: typeof result.disclaimer === 'string' ? result.disclaimer : 'AI 生成的反馈仅供参考，不等同于专业人工评分。',
        provider: 'WorkBuddy AI',
        model: result.model || cachedModel,
        usage: {},
        costCny: 0
      });
    }).catch(function (err) {
      return json({ error: friendlyError(err) }, 502);
    });
  }

  function handleTranscribe() {
    return Promise.resolve(json({
      error: '语音自动转写未配置。请在「Import My Transcript」中粘贴口译转写文字，再点击生成 AI 复盘。'
    }, 503));
  }

  // Audio uploads live in memory so recorded clips remain usable in this tab.
  var uploads = new Map();

  function handleUploads(method, path, init) {
    if (method === 'POST') {
      var id = 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      var file = null;
      try {
        var form = init.body instanceof FormData ? init.body : new FormData();
        file = form.get('file') || form.get('audio');
      } catch (e) { file = null; }
      var meta = {
        id: id,
        filename: file && file.name ? file.name : id + '.webm',
        originalName: file && file.name ? file.name : id + '.webm',
        mimeType: file && file.type ? file.type : 'audio/webm',
        size: file && file.size ? file.size : 0,
        createdAt: new Date().toISOString()
      };
      uploads.set(id, { meta: meta, blob: file });
      return Promise.resolve(json(meta));
    }
    if (method === 'DELETE') {
      var parts = path.split('/').filter(Boolean);
      uploads.delete(parts[2]);
      return Promise.resolve(json({ ok: true }));
    }
    return Promise.resolve(json(Array.from(uploads.values()).map(function (u) { return u.meta; })));
  }

  function handleUploadAudio(path) {
    var parts = path.split('/').filter(Boolean);
    var entry = uploads.get(parts[2]);
    if (!entry || !entry.blob) return Promise.resolve(json({ error: '音频不存在，请重新录制。' }, 404));
    return Promise.resolve(new Response(entry.blob, { status: 200, headers: { 'Content-Type': entry.meta.mimeType || 'audio/webm' } }));
  }

  function handleUnsupported() {
    return Promise.resolve(json({ error: '该功能在静态部署版本中不可用。' }, 501));
  }

  function route(url, method, init) {
    if (url === '/api/status') return handleStatus();
    if (url === '/api/ai/usage') return handleUsage();
    if (url === '/api/ai/test') return handleTest();
    if (url === '/api/ai/review') return handleReview(init);
    if (url === '/api/stt/transcribe') return handleTranscribe();
    if (url === '/api/uploads' || url.indexOf('/api/uploads/') === 0) {
      if (/\/audio$/.test(url)) return handleUploadAudio(url);
      return handleUploads(method, url, init);
    }
    return handleUnsupported();
  }

  var nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var target = url.replace(/^https?:\/\/[^/]+/, '');
    if (target.indexOf('/api/') !== 0) return nativeFetch(input, init);
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    try {
      return route(target, method, init || {}).catch(function (err) {
        return json({ error: err && err.message ? err.message : '请求失败' }, 500);
      });
    } catch (err) {
      return Promise.resolve(json({ error: err && err.message ? err.message : '请求失败' }, 500));
    }
  };

  window.__interpretingLabApiShim = true;
})();
