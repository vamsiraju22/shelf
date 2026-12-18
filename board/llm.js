/* Shelf LLM layer: streaming + JSON-schema validation + retry-once.
   Plain fetch (no SDK, no build step) so it runs inside the extension and in Node 18+ for the benchmark.
   Providers: Anthropic (Claude Haiku) and Google (Gemini Flash). */
(function (root) {
  'use strict';

  // ── 1. The schema every reply must follow ────────────────────────────────
  const NOTE_SCHEMA = {
    type: 'object',
    required: ['title', 'summary', 'key_points', 'tags', 'category', 'sentiment', 'confidence'],
    additionalProperties: false,
    properties: {
      title:      { type: 'string', minLength: 3, maxLength: 80 },
      summary:    { type: 'string', minLength: 10, maxLength: 300 },
      key_points: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', minLength: 3, maxLength: 160 } },
      tags:       { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', minLength: 2, maxLength: 24 } },
      category:   { type: 'string', enum: ['article', 'quote', 'idea', 'task', 'reference', 'other'] },
      sentiment:  { type: 'string', enum: ['positive', 'neutral', 'negative'] },
      confidence: { type: 'number', minimum: 0, maximum: 1 }
    }
  };

  // ── 2. Small JSON-Schema validator (the subset we use) ───────────────────
  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v; // object, string, number, boolean
  }
  function validate(schema, value, path) {
    path = path || '$';
    const errs = [];
    const t = typeOf(value);
    if (schema.type && t !== schema.type) {
      errs.push(path + ': expected ' + schema.type + ' but got ' + t);
      return errs;
    }
    if (schema.enum && schema.enum.indexOf(value) < 0)
      errs.push(path + ': must be one of ' + schema.enum.join(', ') + ' (got ' + JSON.stringify(value) + ')');
    if (t === 'string') {
      if (schema.minLength != null && value.length < schema.minLength) errs.push(path + ': too short (min ' + schema.minLength + ' chars)');
      if (schema.maxLength != null && value.length > schema.maxLength) errs.push(path + ': too long (' + value.length + ' chars, max ' + schema.maxLength + ')');
    }
    if (t === 'number') {
      if (schema.minimum != null && value < schema.minimum) errs.push(path + ': must be >= ' + schema.minimum);
      if (schema.maximum != null && value > schema.maximum) errs.push(path + ': must be <= ' + schema.maximum);
    }
    if (t === 'array') {
      if (schema.minItems != null && value.length < schema.minItems) errs.push(path + ': needs at least ' + schema.minItems + ' item(s)');
      if (schema.maxItems != null && value.length > schema.maxItems) errs.push(path + ': has ' + value.length + ' items, max ' + schema.maxItems);
      if (schema.items) value.forEach(function (v, i) { errs.push.apply(errs, validate(schema.items, v, path + '[' + i + ']')); });
    }
    if (t === 'object') {
      (schema.required || []).forEach(function (k) { if (!(k in value)) errs.push(path + '.' + k + ': required field is missing'); });
      const props = schema.properties || {};
      Object.keys(value).forEach(function (k) {
        if (props[k]) errs.push.apply(errs, validate(props[k], value[k], path + '.' + k));
        else if (schema.additionalProperties === false) errs.push(path + '.' + k + ': unexpected field');
      });
    }
    return errs;
  }

  // Pull a JSON object out of a reply (tolerates ```json fences and stray prose)
  function extractJson(text) {
    let s = String(text || '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    return JSON.parse(s); // throws on invalid JSON
  }

  // ── 2b. A second, smaller schema: a one-click caption + tags for the widget ──
  const CAPTION_SCHEMA = {
    type: 'object',
    required: ['caption', 'tags'],
    additionalProperties: false,
    properties: {
      caption: { type: 'string', minLength: 3, maxLength: 60 },
      tags:    { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', minLength: 2, maxLength: 20 } }
    }
  };

  // ── 2c. A third schema: a structured read of the WHOLE board, before any prose is written ──
  const BOARD_SCHEMA = {
    type: 'object',
    required: ['overview', 'themes', 'highlights', 'item_count'],
    additionalProperties: false,
    properties: {
      overview:   { type: 'string', minLength: 20, maxLength: 400 },
      themes:     { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', minLength: 2, maxLength: 30 } },
      highlights: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', minLength: 5, maxLength: 160 } },
      item_count: { type: 'number', minimum: 0 }
    }
  };

  // ── 2d. A batch schema: tags for MANY cards in one request (the "Tag all" action) ──
  // One call for a whole board instead of one call per card — far fewer requests, far less
  // chance of hitting a per-minute rate limit. Each entry echoes the card id it belongs to.
  const TAGS_BATCH_SCHEMA = {
    type: 'object',
    required: ['items'],
    additionalProperties: false,
    properties: {
      items: {
        type: 'array', minItems: 1, maxItems: 60,
        items: {
          type: 'object', required: ['id', 'tags'], additionalProperties: false,
          properties: {
            id:   { type: 'string', minLength: 1, maxLength: 64 },
            tags: { type: 'array', minItems: 0, maxItems: 6, items: { type: 'string', minLength: 2, maxLength: 24 } }
          }
        }
      }
    }
  };

  // ── 3. Prompts ───────────────────────────────────────────────────────────
  const SYSTEM =
    'You turn a captured research note into structured metadata for a whiteboard app.\n' +
    'Reply with ONE JSON object and nothing else (no markdown, no code fences, no commentary).\n' +
    'The JSON must follow this JSON Schema exactly:\n' + JSON.stringify(NOTE_SCHEMA) + '\n' +
    'Rules: title <= 80 chars; summary 10-300 chars; 1-5 key_points; 1-5 lowercase tags; ' +
    'category is one of article, quote, idea, task, reference, other; sentiment is positive, neutral or negative; ' +
    'confidence is a number from 0 to 1. Do not add other fields.';

  const CAPTION_SYSTEM =
    'You write a short, specific caption and a few tags for a clip saved to a personal research whiteboard, ' +
    'so it is easy to recognise and find again later.\n' +
    'Reply with ONE JSON object and nothing else (no markdown, no code fences, no commentary).\n' +
    'The JSON must follow this JSON Schema exactly:\n' + JSON.stringify(CAPTION_SCHEMA) + '\n' +
    'Rules: caption <= 60 chars, specific rather than generic (name the actual subject, don\'t write ' +
    '"a note about..."); 1-4 short lowercase tags. Do not add other fields.';

  const BOARD_SYSTEM =
    'You read a JSON array describing every item on a person\'s visual research whiteboard (captured notes, ' +
    'links, screenshots, highlights) and report back a structured read of the board as a whole.\n' +
    'Some of the screenshots/images on the board may also be attached to this message as actual images — ' +
    'look at them and fold what they show into your reading; they correspond to the items marked "is_image": true.\n' +
    'Reply with ONE JSON object and nothing else (no markdown, no code fences, no commentary).\n' +
    'The JSON must follow this JSON Schema exactly:\n' + JSON.stringify(BOARD_SCHEMA) + '\n' +
    'Rules: overview is 1-3 plain sentences describing what the board is about; 1-6 short lowercase themes; ' +
    '1-6 highlights, each one specific item or pattern worth noting; item_count is the number of items given. ' +
    'Do not add other fields.';

  const TAGS_BATCH_SYSTEM =
    'You read a JSON array of short items from a person\'s visual research whiteboard and assign a few ' +
    'search tags to each one, so they are easy to find later.\n' +
    'Reply with ONE JSON object and nothing else (no markdown, no code fences, no commentary).\n' +
    'The JSON must follow this JSON Schema exactly:\n' + JSON.stringify(TAGS_BATCH_SCHEMA) + '\n' +
    'Rules: return exactly one entry per input item, echoing its "id" verbatim; give each item 2-6 short ' +
    'lowercase tags that capture its topic or purpose; reuse the same tag across related items so the board ' +
    'clusters well. Do not invent ids and do not add other fields.';

  const SIMPLIFY_SYSTEM =
    'You rewrite text in simpler, clearer language for someone saving it to a personal notes app. ' +
    'Keep the meaning and every key fact, shorten where you can. ' +
    'Reply with the rewritten text only — no preamble, no quotes, no markdown, no commentary.';

  function userPrompt(note) {
    return 'Captured note:\n"""\n' + String(note).slice(0, 6000) + '\n"""';
  }
  function captionUserPrompt(note) {
    return 'Clipped text:\n"""\n' + String(note).slice(0, 4000) + '\n"""';
  }
  function boardUserPrompt(itemsJson) {
    return 'Board items (JSON array):\n' + String(itemsJson).slice(0, 12000);
  }
  function simplifyUserPrompt(text) {
    return String(text).slice(0, 6000);
  }
  function tagsBatchUserPrompt(itemsJson) {
    return 'Items (JSON array of {id, text}):\n' + String(itemsJson).slice(0, 18000);
  }
  function retryPrompt(errors) {
    return 'Your previous reply was rejected by validation:\n- ' + errors.join('\n- ') +
      '\nReturn a corrected JSON object only, following the schema exactly.';
  }

  // ── 4. Providers (streaming over SSE) ────────────────────────────────────
  const PRICING = { // USD per 1M tokens {in, out}. Edit if the provider changes prices.
    'claude-haiku-5-5':      { in: 0.10, out: 0.50 },
    'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 }, // current default; check ai.google.dev/pricing if cost matters
    'gemini-3.1-flash-lite': { in: 0.25, out: 1.50 }, // second benchmark model (Google pricing, Dec 2026)
    // Retired by Google — kept only so old saved settings still price correctly.
    // New API keys get HTTP 404 "no longer available to new users" on these.
    'gemini-2.5-flash':      { in: 0.30, out: 2.50 },
    'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 }
  };
  function cost(model, usage) {
    const p = PRICING[model];
    if (!p || !usage) return null;
    return (usage.inputTokens * p.in + usage.outputTokens * p.out) / 1e6;
  }

  // Read an SSE response body, calling onEvent(dataString) for each "data:" event
  async function readSSE(res, onEvent) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    function flushBlocks(final) {
      let i;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
        emitBlock(block);
      }
      if (final && buf.trim()) {
        emitBlock(buf);
        buf = '';
      }
    }
    function emitBlock(block) {
      const data = block.split(/\r?\n/).filter(function (l) { return l.indexOf('data:') === 0; })
        .map(function (l) { return l.slice(5).replace(/^ /, ''); }).join('\n');
      if (data && data !== '[DONE]') onEvent(data);
    }
    for (;;) {
      const r = await reader.read();
      if (r.done) {
        buf += dec.decode();
        flushBlocks(true);
        break;
      }
      buf += dec.decode(r.value, { stream: true });
      flushBlocks(false);
    }
  }

  async function httpError(res) {
    let body = '';
    try { body = await res.text(); } catch (e) {}
    let msg = body;
    let retryAfterMs = null;
    try {
      const j = JSON.parse(body);
      msg = (j.error && (j.error.message || j.error)) || body;
      // Google's 400s say only "Request contains an invalid argument" in
      // .message and name the offending field in .details — keep both.
      // A 429 carries a RetryInfo entry with retryDelay like "35s" — honor it.
      const det = j.error && j.error.details;
      if (Array.isArray(det)) {
        const fields = [];
        det.forEach(function (d) {
          (d.fieldViolations || []).forEach(function (v) {
            fields.push([v.field, v.description].filter(Boolean).join(': '));
          });
          if (!d.fieldViolations && d.reason) fields.push(d.reason);
          if (d.retryDelay) {
            const m = /([\d.]+)\s*s/.exec(String(d.retryDelay));
            if (m) retryAfterMs = Math.round(parseFloat(m[1]) * 1000);
          }
        });
        if (fields.length) msg = msg + ' [' + fields.join('; ') + ']';
      }
    } catch (e) {}
    // Anthropic (and proxies) report the wait in a Retry-After header, in seconds.
    if (retryAfterMs == null) {
      const ra = res.headers && res.headers.get && res.headers.get('retry-after');
      if (ra && !isNaN(+ra)) retryAfterMs = Math.round(+ra * 1000);
    }
    const err = new Error('HTTP ' + res.status + ': ' + String(msg).slice(0, 300));
    err.status = res.status;
    err.retryAfterMs = retryAfterMs;
    return err;
  }

  // messages: [{role:'user'|'assistant', text}]
  async function streamAnthropic(o, messages, onDelta) {
    const body = {
      model: o.model, max_tokens: o.json === false ? 2048 : 1024, stream: true, system: o.system,
      output_config: { effort: 'low' },
      messages: messages.map(function (m) {
        if (!m.images || !m.images.length) return { role: m.role, content: m.text };
        // Multimodal message: Claude wants a content array of text + image blocks.
        var content = [{ type: 'text', text: m.text }];
        m.images.forEach(function (img) {
          content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } });
        });
        return { role: m.role, content: content };
      })
    };
    if (o.search) body.tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }];
    const res = await (o.fetch || fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: o.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': o.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw await httpError(res);
    let text = '', inT = 0, outT = 0, stop = null;
    const sources = [];
    await readSSE(res, function (data) {
      let ev; try { ev = JSON.parse(data); } catch (e) { return; }
      if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'web_search_tool_result' && Array.isArray(ev.content_block.content))
        ev.content_block.content.forEach(function (r) { if (r && r.url && !sources.some(function (x) { return x.url === r.url; })) sources.push({ url: r.url, title: r.title || r.url }); });
      if (ev.type === 'message_start' && ev.message && ev.message.usage) inT = ev.message.usage.input_tokens || 0;
      else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; onDelta && onDelta(ev.delta.text, text); }
      else if (ev.type === 'message_delta') {
        if (ev.usage) outT = ev.usage.output_tokens || outT;
        if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
      } else if (ev.type === 'error') throw Object.assign(new Error('Stream error: ' + ((ev.error && ev.error.message) || 'unknown')), { status: ev.error && ev.error.type === 'overloaded_error' ? 529 : undefined });
    });
    return { text: text, usage: { inputTokens: inT, outputTokens: outT }, stop: stop, sources: sources };
  }

  // Gemini 3.x replaced the numeric thinkingBudget with a named thinkingLevel.
  // Sending thinkingBudget to a 3.x model is a hard 400 ("invalid argument"),
  // and sending both at once is also a 400. 2.5 models only understand the old
  // field, so pick one by model family rather than sending both.
  function thinkingConfigFor(model) {
    return /^gemini-2\.5/.test(String(model))
      ? { thinkingBudget: 0 }        // 2.5: 0 disables thinking
      : { thinkingLevel: 'minimal' };// 3.x: lowest level; no true "off" exists
  }

  async function streamGemini(o, messages, onDelta) {
    const genCfg = { maxOutputTokens: o.json ? 1024 : 2048, thinkingConfig: thinkingConfigFor(o.model) };
    // Only force JSON MIME type for schema-validated calls; plain chat/simplify return prose.
    if (o.json) genCfg.responseMimeType = 'application/json';
    const body = {
      contents: messages.map(function (m) {
        var parts = [{ text: m.text }];
        // Multimodal message: Gemini wants inlineData parts (base64, no data: prefix).
        if (m.images && m.images.length) m.images.forEach(function (img) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
        });
        return { role: m.role === 'assistant' ? 'model' : 'user', parts: parts };
      }),
      generationConfig: genCfg
    };
    if (o.system) body.systemInstruction = { parts: [{ text: o.system }] };
    if (o.search) body.tools = [{ google_search: {} }];   // Google Search grounding
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(o.model) + ':streamGenerateContent?alt=sse';
    const res = await (o.fetch || fetch)(url, {
      method: 'POST', signal: o.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': o.apiKey },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw await httpError(res);
    let text = '', inT = 0, outT = 0, stop = null;
    const sources = [];
    await readSSE(res, function (data) {
      let ev; try { ev = JSON.parse(data); } catch (e) { return; }
      if (ev.error) throw Object.assign(new Error('Stream error: ' + (ev.error.message || JSON.stringify(ev.error))), { status: ev.error.code });
      const c = ev.candidates && ev.candidates[0];
      if (c && c.content && c.content.parts) c.content.parts.forEach(function (p) { if (p.text && !p.thought) { text += p.text; onDelta && onDelta(p.text, text); } });
      if (c && c.finishReason) stop = c.finishReason;
      if (c && c.groundingMetadata && c.groundingMetadata.groundingChunks) c.groundingMetadata.groundingChunks.forEach(function (g) {
        const w = g && g.web; if (w && w.uri && !sources.some(function (x) { return x.url === w.uri; })) sources.push({ url: w.uri, title: w.title || w.uri });
      });
      if (ev.usageMetadata) {
        inT = ev.usageMetadata.promptTokenCount || inT;
        outT = (ev.usageMetadata.candidatesTokenCount || 0) + (ev.usageMetadata.thoughtsTokenCount || 0);
      }
    });
    return { text: text, usage: { inputTokens: inT, outputTokens: outT }, stop: stop, sources: sources };
  }

  const PROVIDERS = {
    anthropic: { label: 'Claude Haiku', defaultModel: 'claude-haiku-5-5', stream: streamAnthropic },
    gemini:    { label: 'Gemini Flash Lite', defaultModel: 'gemini-3.5-flash-lite', stream: streamGemini }
  };

  // ── 4b. Busy servers: retry with backoff, then fall back to a backup model ──
  // Gemini sometimes answers 503 "model is experiencing high demand" (Claude: 529 "overloaded").
  // That is the server being busy, not a bad request, so: wait 1s and try again, wait 3s and try again,
  // then switch to the backup model (2 tries). A retired model (404 "no longer available") skips
  // straight to the backup. Anything else (bad key, 400, 429 quota) is thrown at once, as before.
  // This sits UNDER the schema loop: schema retries are about bad JSON, these are about a busy server.
  const FALLBACK_MODELS = { gemini: ['gemini-3.1-flash-lite'], anthropic: [] };
  const BUSY_RETRY_DELAYS_MS = [1000, 3000];
  const SHORT_NAME = { gemini: 'Gemini', anthropic: 'Claude' };
  function isBusy(e) {
    if (!e || e.name === 'AbortError') return false;
    if ([500, 502, 503, 504, 529].indexOf(e.status) >= 0) return true;
    return /overloaded|high demand|UNAVAILABLE|try again later/i.test(String(e.message || ''));
  }
  function isRetired(e) { return !!e && e.status === 404; }
  function pause(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', function () { clearTimeout(t); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); }, { once: true });
    });
  }
  // Same contract as prov.stream, plus r.model (the model that answered) and r.fellBack.
  // onStatus({type:'retry'|'fallback', message, model, attempt, of, waitMs}) lets the UI explain the pause
  // and reset any half-streamed text (a retry starts the reply again from the first letter).
  async function streamWithFallback(provider, o, messages, onDelta, onStatus) {
    const prov = PROVIDERS[provider];
    const name = SHORT_NAME[provider] || provider;
    const chain = [o.model].concat((FALLBACK_MODELS[provider] || []).filter(function (m) { return m !== o.model; }));
    let lastErr = null;
    for (let mi = 0; mi < chain.length; mi++) {
      const model = chain[mi];
      if (mi > 0) onStatus && onStatus({
        type: 'fallback', model: model, from: chain[mi - 1],
        message: (isRetired(lastErr) ? chain[mi - 1] + ' is no longer available.' : name + ' (' + chain[mi - 1] + ') is still busy.') + ' Switching to the backup model ' + model + '…'
      });
      const tries = mi === 0 ? BUSY_RETRY_DELAYS_MS.length + 1 : 2;
      for (let t = 1; t <= tries; t++) {
        try {
          const r = await prov.stream(Object.assign({}, o, { model: model }), messages, onDelta);
          r.model = model; r.fellBack = mi > 0;
          return r;
        } catch (e) {
          lastErr = e;
          if (isRetired(e) && mi < chain.length - 1) break;  // dead model: go to the backup now
          if (!isBusy(e)) throw e;                          // not a busy server: don't hide real errors
          if (t < tries) {
            const ms = Math.min(8000, Math.max(e.retryAfterMs || 0, BUSY_RETRY_DELAYS_MS[t - 1] || 1000));
            onStatus && onStatus({ type: 'retry', model: model, attempt: t + 1, of: tries, waitMs: ms,
              message: name + ' is busy right now' + (e.status ? ' (HTTP ' + e.status + ')' : '') + '. Retrying in ' + Math.round(ms / 1000) + 's… (try ' + (t + 1) + ' of ' + tries + ')' });
            await pause(ms, o.signal);
          }
        }
      }
    }
    if (isBusy(lastErr)) {
      const err = new Error(name + ' is overloaded right now (tried ' + chain.join(' and ') + '). Please try again in a minute.');
      err.status = lastErr.status || 503; err.busy = true; err.cause = lastErr;
      throw err;
    }
    throw lastErr;
  }

  // ── 5. The loop, shared by every schema-checked call ──────────────────────
  // 1. Send the prompt and the schema.
  // 2. Parse the reply as JSON.
  // 3. Validate each field against the schema.
  // 4. If it fails, send the error message back and ask again. Stop after maxAttempts tries.
  // 5. If it still fails, out.needsHuman is set — the caller hands the case to a person.
  // opts: {provider, apiKey, model, schema, system, buildUserPrompt, buildRetryPrompt, maxAttempts,
  //        note, onDelta(chunk, fullText), onAttempt(n), signal, fetch}
  async function runSchemaLoop(opts) {
    const prov = PROVIDERS[opts.provider];
    if (!prov) throw new Error('Unknown provider: ' + opts.provider);
    const model = opts.model || prov.defaultModel;
    const maxAttempts = opts.maxAttempts || 2;
    const o = { model: model, apiKey: opts.apiKey, signal: opts.signal, fetch: opts.fetch, system: opts.system, json: true };
    const t0 = Date.now();
    const out = {
      ok: false, data: null, attempts: 0, validFirstTry: false, jsonFirstTry: false, errors: [], needsHuman: false,
      usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: 0, firstTokenMs: null, cost: null, model: model, provider: opts.provider, raw: ''
    };
    const messages = [{ role: 'user', text: opts.buildUserPrompt(opts.note) }];
    // Optional images (e.g. board screenshots) ride on the first user message so the
    // model can actually see them. They stay attached across retries (whole convo resent).
    if (opts.images && opts.images.length) messages[0].images = opts.images;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      out.attempts = attempt;
      opts.onAttempt && opts.onAttempt(attempt, out.errors.slice());
      let r;
      try {
        r = await streamWithFallback(opts.provider, o, messages, function (chunk, full) {
          if (attempt === 1 && out.firstTokenMs == null) out.firstTokenMs = Date.now() - t0;
          opts.onDelta && opts.onDelta(chunk, full, attempt);
        }, opts.onStatus);
        // If the backup model answered, keep using it for a schema retry, and bill it correctly.
        if (r.model !== o.model) { o.model = r.model; out.model = r.model; out.fellBack = true; }
      } catch (e) {
        out.errors = [(e && e.message) || String(e)];
        out.fatal = true; // network/auth/HTTP failure: not a validation failure, don't retry
        out.status = e && e.status;            // HTTP status if there was one
        out.rateLimited = (e && e.status) === 429; // transient: caller may back off and retry
        out.retryAfterMs = e && e.retryAfterMs; // server-suggested wait, if any
        out.busy = !!(e && e.busy);            // still overloaded after busy-retries and the backup model
        if (e && e.name === 'AbortError') throw e; // Stop pressed: let the caller show "stopped"
        break;
      }
      out.usage.inputTokens += r.usage.inputTokens;
      out.usage.outputTokens += r.usage.outputTokens;
      out.raw = r.text;

      let parsed, errs;
      try { parsed = extractJson(r.text); errs = validate(opts.schema, parsed); if (attempt === 1) out.jsonFirstTry = true; }
      catch (e) { errs = ['Reply is not valid JSON: ' + e.message]; }

      if (!errs.length) { out.ok = true; out.data = parsed; out.validFirstTry = attempt === 1; out.errors = []; break; }
      out.errors = errs;
      if (attempt === maxAttempts) { out.needsHuman = true; break; } // exhausted retries: hand off to a person
      messages.push({ role: 'assistant', text: r.text || '(empty reply)' });
      messages.push({ role: 'user', text: opts.buildRetryPrompt(errs) });
    }
    out.latencyMs = Date.now() - t0;
    out.cost = cost(out.model, out.usage);
    return out;
  }

  // analyze(): the full note → {title, summary, key_points, tags, category, sentiment, confidence} panel.
  function analyze(opts) {
    return runSchemaLoop(Object.assign({}, opts, {
      schema: NOTE_SCHEMA, system: SYSTEM, maxAttempts: 2,
      buildUserPrompt: userPrompt, buildRetryPrompt: retryPrompt
    }));
  }

  // caption(): one-click {caption, tags} for the floating widget. Defaults to Gemini Flash-Lite —
  // small schema, cheap/fast model, 3 tries before handing off to the person (out.needsHuman).
  function caption(opts) {
    return runSchemaLoop(Object.assign({}, opts, {
      provider: opts.provider || 'gemini', model: opts.model || 'gemini-3.5-flash-lite',
      schema: CAPTION_SCHEMA, system: CAPTION_SYSTEM, maxAttempts: 3,
      buildUserPrompt: captionUserPrompt, buildRetryPrompt: retryPrompt
    }));
  }

  // analyzeBoard(): a JSON array of board items → the validated BOARD_SCHEMA read of the whole board.
  // This always runs before any prose summary is written — the summary is grounded in this JSON, not freeform.
  function analyzeBoard(opts) {
    return runSchemaLoop(Object.assign({}, opts, {
      schema: BOARD_SCHEMA, system: BOARD_SYSTEM, maxAttempts: 3,
      buildUserPrompt: boardUserPrompt, buildRetryPrompt: retryPrompt
    }));
  }

  // tagBatch(): tags for many cards in ONE schema-validated request. opts.note is the
  // JSON string of [{id, text}, ...]; returns the usual runSchemaLoop result whose
  // out.data.items is [{id, tags}, ...]. One call for a whole board, not one per card.
  function tagBatch(opts) {
    return runSchemaLoop(Object.assign({}, opts, {
      schema: TAGS_BATCH_SCHEMA, system: TAGS_BATCH_SYSTEM, maxAttempts: 2,
      buildUserPrompt: tagsBatchUserPrompt, buildRetryPrompt: retryPrompt
    }));
  }

  // ── 6. chat(): a plain streamed reply, no schema — used once we already have validated JSON to talk about ──
  // opts: {provider, apiKey, model, system, messages, onDelta(chunk, fullText), signal, fetch}
  async function chat(opts) {
    const prov = PROVIDERS[opts.provider];
    if (!prov) throw new Error('Unknown provider: ' + opts.provider);
    const model = opts.model || prov.defaultModel;
    const o = { model: model, apiKey: opts.apiKey, signal: opts.signal, fetch: opts.fetch, system: opts.system, json: false, search: !!opts.search };
    const t0 = Date.now();
    const r = await streamWithFallback(opts.provider, o, opts.messages, opts.onDelta, opts.onStatus);
    return { text: r.text, sources: r.sources || [], usage: r.usage, cost: cost(r.model, r.usage), latencyMs: Date.now() - t0, model: r.model, fellBack: !!r.fellBack, provider: opts.provider };
  }

  // simplify(): one-shot rewrite for the widget's Simplify button. No JSON schema — it's plain text in, plain text out.
  function simplify(opts) {
    return chat(Object.assign({}, opts, {
      provider: opts.provider || 'gemini', model: opts.model || 'gemini-3.5-flash-lite',
      system: SIMPLIFY_SYSTEM, messages: [{ role: 'user', text: simplifyUserPrompt(opts.note) }]
    }));
  }

  const api = {
    NOTE_SCHEMA: NOTE_SCHEMA, CAPTION_SCHEMA: CAPTION_SCHEMA, BOARD_SCHEMA: BOARD_SCHEMA, TAGS_BATCH_SCHEMA: TAGS_BATCH_SCHEMA,
    validate: validate, extractJson: extractJson,
    analyze: analyze, caption: caption, analyzeBoard: analyzeBoard, chat: chat, simplify: simplify, tagBatch: tagBatch,
    PROVIDERS: PROVIDERS, PRICING: PRICING, cost: cost, SYSTEM: SYSTEM,
    FALLBACK_MODELS: FALLBACK_MODELS, BUSY_RETRY_DELAYS_MS: BUSY_RETRY_DELAYS_MS, isBusy: isBusy
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ShelfLLM = api;
})(typeof self !== 'undefined' ? self : this);
