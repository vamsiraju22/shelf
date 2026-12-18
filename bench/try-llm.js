#!/usr/bin/env node
/* Run llm.js ONCE and watch the schema-validate-retry loop execute, step by step.
   This is NOT the benchmark (bench/run.js runs 12 fixed tasks to measure averages).
   This runs a single call on the hardcoded `note` below and narrates each stage.

   Usage:
     node bench/try-llm.js                         # real Gemini (reads GEMINI_API_KEY from .env)
     node bench/try-llm.js --mock                  # fake fetch, no key, no network
     node bench/try-llm.js --mock --busy analyze   # fake a busy main model (HTTP 503): retries with backoff, then the backup model answers
     node bench/try-llm.js analyze                 # caption (default) | simplify | analyze
     node bench/try-llm.js board <backup.json>     # analyzeBoard() on a Shelf backup, WITH screenshots (vision)

   Note on `board` mode: the real extension downscales each screenshot to ~640px
   JPEG in the browser (canvas) before sending. Node has no canvas, so this test
   sends them RAW, capped in count/size to stay under Gemini's 20MB request limit.
   The vision result is the same kind; the request is just larger than production.
*/
const fs = require('fs');
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) {}
const L = require('../board/llm.js');

const argv = process.argv.slice(2);
const mock = argv.includes('--mock');
const busy = argv.includes('--busy'); // mock only: main model always answers 503 "high demand"
const boardIdx = argv.indexOf('board');
const boardPath = boardIdx >= 0 ? argv.slice(boardIdx + 1).find(a => a !== '--mock') : null;
const which = argv.find(a => ['caption', 'simplify', 'analyze'].includes(a)) || 'caption';
const apiKey = mock ? 'mock' : process.env.GEMINI_API_KEY;

const line = (s = '') => console.log(s);
const rule = () => line('─'.repeat(64));

// A fake fetch so --mock runs with no network/key. It emits the reply as MANY
// small SSE events with a short delay between them, so you can watch it stream
// in piece by piece — the same way real Gemini sends it.
function mockFetch(url, init) {
  if (busy && String(url).indexOf(L.PROVIDERS.gemini.defaultModel) >= 0) {
    const body = JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' } });
    return Promise.resolve({ ok: false, status: 503, headers: { get: () => null }, text: async () => body });
  }
  // Detect what kind of reply to fake by inspecting the outgoing request.
  let wantsJson = false;
  try { wantsJson = JSON.parse(init.body).generationConfig.responseMimeType === 'application/json'; } catch (e) {}
  // On the retry turn the request carries our validation errors; the fake model then "fixes" its reply,
  // so --mock analyze shows the full loop: attempt 1 rejected → errors sent back → attempt 2 valid.
  const isRetry = String(init.body || '').indexOf('rejected by validation') >= 0;
  const reply = !wantsJson
    // prose path: plain summary (board mode) or the simplify rewrite
    ? (boardIdx >= 0
        ? 'This board is a study log on how large language models work — pretraining, fine-tuning, RLHF, agents and tokenisation — mixing your own notes with meeting screenshots.'
        : 'Models read a lot but write a little. Reading text is cheap; creating each new word is expensive, so they are built to take in huge inputs but keep answers short.')
    // JSON path: board read, note analysis, or caption
    : JSON.stringify(boardIdx >= 0
        ? { overview: 'A personal study board on how large language models are built and used, from pretraining to agents.', themes: ['llm', 'pretraining', 'fine-tuning', 'agents', 'tokens'], highlights: ['notes on RLHF and mixture-of-experts', 'screenshots from an EAG session', 'the input-vs-output token question'], item_count: 45 }
        : which === 'analyze'
          ? { title: 'Why models read more than they write', summary: 'Input vs output token asymmetry in LLMs.', key_points: ['reading is cheap', 'generation is expensive'], tags: ['llm', 'tokens'], category: isRetry ? 'idea' : 'technology', sentiment: 'neutral', confidence: 0.9 }
          : { caption: 'Why LLMs read millions but write thousands', tags: ['llm', 'tokens', 'inference'] });
  const enc = new TextEncoder();
  // chop the reply into ~8-char pieces, one SSE event each
  const pieces = reply.match(/[\s\S]{1,8}/g) || [reply];
  return Promise.resolve({ ok: true, body: new ReadableStream({ async start(c) {
    for (let i = 0; i < pieces.length; i++) {
      await new Promise(r => setTimeout(r, 45));          // visible per-chunk delay
      const ev = { candidates: [{ content: { parts: [{ text: pieces[i] }] } }] };
      if (i === pieces.length - 1) { ev.candidates[0].finishReason = 'STOP'; ev.usageMetadata = { promptTokenCount: 180, candidatesTokenCount: 22 }; }
      c.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\n\n'));
    }
    c.close();
  } }) });
}

// The schema the loop validates each reply against (simplify has none).
const SCHEMA_FOR = { caption: L.CAPTION_SCHEMA, analyze: L.NOTE_SCHEMA };

// ── Same TEXT extraction the real panel uses (board/ai.js), replicated for Node. ──
function boardTextFor(d) {
  const t = d.type;
  if (t === 'highlight') return (d.hlText || d.text || '').slice(0, 300);
  if (t === 'link') return [d.title || '', d.url || ''].filter(Boolean).join(' — ').slice(0, 300);
  if (t === 'template') return (d.fields || []).map(f => (f.label || f.key || '') + ': ' + (f.value || '')).join('; ').slice(0, 300);
  if (t === 'screenshot' || t === 'image') return (d.note || d.title || '').slice(0, 300);
  return (d.text || d.note || '').slice(0, 300);
}
function boardItemForModel(d) {
  const o = { type: d.type, title: (d.title || '').slice(0, 100), text: boardTextFor(d), tags: d.tags || [] };
  const src = d.sourceTitle || d.sourceUrl;
  if (src) o.source = String(src).slice(0, 100);
  if (d.type === 'screenshot' || d.type === 'image') o.is_image = true;
  return o;
}
// Node can't downscale (no canvas), so send raw, capped: max 6 images and ~14MB total base64.
function collectBoardImagesNode(items, maxCount, maxTotalChars) {
  const out = []; let total = 0;
  for (const d of items) {
    if (out.length >= maxCount) break;
    const u = d.imageData;
    if (typeof u !== 'string' || u.indexOf('data:image') !== 0) continue;
    const semi = u.indexOf(';'), comma = u.indexOf(',');
    if (semi < 0 || comma < 0) continue;
    const mimeType = u.slice(5, semi), data = u.slice(comma + 1);
    if (total + data.length > maxTotalChars) { line(`  (skipped one ${mimeType} — would exceed the ${Math.round(maxTotalChars / 1e6)}MB request cap)`); continue; }
    total += data.length;
    out.push({ mimeType, data, _kb: Math.round(data.length / 1024) });
  }
  return out;
}

async function runBoard() {
  const abs = path.resolve(boardPath);
  let backup;
  try { backup = JSON.parse(fs.readFileSync(abs, 'utf8')); }
  catch (e) { line('Could not read/parse that file: ' + abs + '\n  ' + e.message); return; }
  if (backup.app !== 'shelf' || !Array.isArray(backup.items)) { line('Not a Shelf backup (needs app:"shelf" and an items array).'); return; }

  const raw = backup.items.slice(0, 60);
  const items = raw.map(boardItemForModel);
  const images = collectBoardImagesNode(raw, 6, 14e6);

  rule();
  line(`BOARD   "${backup.name || '(untitled)'}"   ${mock ? '(mock)' : '(real Gemini vision)'}`);
  line(`  ${items.length} item(s) → model as text; ${images.length} screenshot(s) → model as images${images.length ? ' [' + images.map(i => i._kb + 'KB').join(', ') + ']' : ''}`);
  const byType = {}; items.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });
  line('  by type: ' + Object.entries(byType).map(([t, n]) => n + ' ' + t).join(', '));
  rule();

  line('\n▶ STEP 1-4  analyzeBoard(): send items JSON + images + BOARD_SCHEMA, validate the reply');
  const analysis = await L.analyzeBoard({
    provider: 'gemini', apiKey, model: 'gemini-3.5-flash-lite',
    note: JSON.stringify(items),
    images: images.map(i => ({ mimeType: i.mimeType, data: i.data })),
    fetch: mock ? mockFetch : undefined,
    onAttempt(n) { if (n > 1) line(`    retry ${n} (previous reply failed validation)`); },
    onStatus(s) { line(`    ⚠ ${s.message}`); },
  });

  if (analysis.fatal) { line('  ✗ request never reached the model: ' + analysis.errors[0]); return; }
  if (!analysis.ok) { line('  ✗ still invalid after retries (needsHuman): ' + analysis.errors.join('; ')); return; }

  line(`  ✓ valid JSON ${analysis.validFirstTry ? 'on first try' : 'after retry'} · attempts=${analysis.attempts}`);
  line('\nVALIDATED BOARD READ (BOARD_SCHEMA):');
  line(JSON.stringify(analysis.data, null, 2).replace(/^/gm, '  '));

  line('\n▶ STEP 5  stream a plain-English summary grounded in that JSON (L.chat, no schema):');
  process.stdout.write('  ');
  const out = await L.chat({
    provider: 'gemini', apiKey, model: 'gemini-3.5-flash-lite',
    system: 'You are Shelf’s board assistant. Be warm, concise, and specific to what is actually on the board.',
    messages: [{ role: 'user', text: 'Structured analysis of my whiteboard (JSON): ' + JSON.stringify(analysis.data) + '\n\nWrite a short, friendly 2-4 sentence summary of what is on this board. Plain prose, no markdown, no JSON.' }],
    fetch: mock ? mockFetch : undefined,
    onDelta: (c) => process.stdout.write(c),
  });
  line('\n');
  rule();
  line(`model=${analysis.model}  board-read latency=${analysis.latencyMs}ms  tokens in=${analysis.usage.inputTokens} out=${analysis.usage.outputTokens}`);
  line(`cost: board-read $${(analysis.cost || 0).toFixed(6)} + summary $${(out.cost || 0).toFixed(6)}`);
}

(async () => {
  if (!mock && !apiKey) { line('No GEMINI_API_KEY in .env — add one, or run with --mock'); return; }
  if (boardIdx >= 0) {
    if (!boardPath) { line('Usage: node bench/try-llm.js board <path-to-backup.json> [--mock]'); return; }
    return runBoard();
  }

  // ── The only input these functions need: a plain string. ──
  const note = `Millions of input tokens but only a few k-output tokens?

The difference between input tokens (2M) and output tokens (16k) in models like Gemini comes down to these facts:

Processing vs Generation: A model can read and process a massive amount of tokens (let's see how)
Memory & Computation Limits: Reading tokens is "free" but generating each token requires sampling and ranking multiple possible next tokens
In short, nowadays models are designed to read huge amounts of data, but optimized to generate only as much as is typically useful. The computational cost of decoding scales differently than encoding.`;

  rule();
  line(`FUNCTION   L.${which}()      ${mock ? '(mock: fake fetch, no network)' : '(real Gemini)'}`);
  line('INPUT TEXT (the "note" the whiteboard/widget would pass in):');
  line(note.split('\n').map(l => '  │ ' + l).join('\n'));
  line('');
  line('SCHEMA  every reply must satisfy this before we use it:');
  if (SCHEMA_FOR[which]) line(JSON.stringify(SCHEMA_FOR[which], null, 2).replace(/^/gm, '  '));
  else line('  (none — simplify is plain text in, plain text out)');
  rule();

  const common = {
    apiKey, note,
    fetch: mock ? mockFetch : undefined,
    // ── These two callbacks are how we watch the loop run live ──
    onAttempt(n, prevErrors) {
      line(`\n▶ ATTEMPT ${n}  (step 1: sending prompt${prevErrors && prevErrors.length ? ' + the validation errors from the last try' : ' + schema'})`);
      if (prevErrors && prevErrors.length) prevErrors.forEach(e => line(`    was rejected for: ${e}`));
      process.stdout.write('  model replies: ');
    },
    onDelta(chunk) {
      process.stdout.write(chunk);   // step 2 forming: raw text streaming in
    },
    // Busy server (503/overloaded): what the UI status line would say while it waits or switches model.
    onStatus(s) { line(`\n    ⚠ ${s.message}`); process.stdout.write('  model replies: '); },
  };

  let out;
  if (which === 'simplify') out = await L.simplify(common);
  else if (which === 'analyze') out = await L.analyze(Object.assign({ provider: 'gemini' }, common));
  else out = await L.caption(common);

  line('\n');
  rule();

  // simplify() has no schema — it's plain text in, plain text out.
  if (which === 'simplify') {
    line('NO SCHEMA (simplify is plain text → plain text)');
    line('\nFINAL TEXT:');
    line('  ' + out.text.replace(/\n/g, '\n  '));
    line(`\nmodel=${out.model}  latency=${out.latencyMs}ms  cost=$${(out.cost || 0).toFixed(6)}`);
    return;
  }

  // Schema path: show what the loop decided.
  line(`STEP 2  parse reply as JSON ....... ${out.jsonFirstTry ? 'was valid JSON on try 1' : 'see attempts above'}`);
  line(`STEP 3  validate against schema ... ${out.ok ? 'ALL FIELDS VALID' : 'FAILED'}`);
  if (out.errors.length) out.errors.forEach(e => line(`           field error: ${e}`));
  line(`STEP 4  retries used .............. ${out.attempts} of max  ${out.validFirstTry ? '(passed first try, no retry needed)' : ''}`);
  line(`STEP 5  hand off to a person? ..... ${out.needsHuman ? 'YES (needsHuman)' : out.fatal ? 'N/A — request never reached the model (fatal)' : 'no'}`);

  line('\nVALIDATED RESULT (this is what the UI would render):');
  line(out.data ? JSON.stringify(out.data, null, 2).replace(/^/gm, '  ') : '  (none — ' + (out.errors[0] || 'unknown') + ')');

  rule();
  if (out.fellBack) line(`(the main model was busy, so the backup model answered)`);
  line(`model=${out.model}  provider=${out.provider}  latency=${out.latencyMs}ms  firstToken=${out.firstTokenMs}ms`);
  line(`tokens in=${out.usage.inputTokens} out=${out.usage.outputTokens}  cost=$${(out.cost || 0).toFixed(6)}`);
  line(`\n  ↑ Note the asymmetry your test text is about: input tokens ≫ output tokens.`);
})();
