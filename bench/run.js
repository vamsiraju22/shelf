#!/usr/bin/env node
/* Baseline benchmark: same task set on two (or three) models.
   Default models: gemini-3.5-flash-lite and gemini-3.1-flash-lite (one free Gemini key),
   plus claude-haiku-5-5 when ANTHROPIC_API_KEY is set.
   Usage:  node bench/run.js [--runs 1] [--mock] [--delay 4000]
     (reads ANTHROPIC_API_KEY / GEMINI_API_KEY from .env, or the shell env)
   --delay  ms to wait between real API calls. Defaults to 4000, i.e. ~15
            requests/min, to stay inside free-tier rate limits. Use --delay 0
            if your key has paid quota. Ignored with --mock.
   Writes bench/results.json and bench/RESULTS.md. */
const fs = require('fs'), path = require('path');
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) {}
const L = require('../board/llm.js');
const tasks = JSON.parse(fs.readFileSync(path.join(__dirname, 'tasks.json'), 'utf8'));
const args = process.argv.slice(2);
const mock = args.includes('--mock');
const runs = +(args[args.indexOf('--runs') + 1]) || 1;
// Pace real calls so a free-tier key doesn't trip HTTP 429 part-way through.
const delayMs = mock ? 0 : (args.includes('--delay') ? Math.max(0, +args[args.indexOf('--delay') + 1] || 0) : 4000);
const sleep = ms => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();

const targets = [
  { provider: 'anthropic', model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5', key: process.env.ANTHROPIC_API_KEY },
  { provider: 'gemini',    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', key: process.env.GEMINI_API_KEY },
  { provider: 'gemini',    model: process.env.GEMINI_MODEL_2 || 'gemini-3.1-flash-lite', key: process.env.GEMINI_API_KEY }
];

// Offline mock: streams SSE in each provider's format; first reply of every 3rd task is invalid to exercise the retry.
function mockFetch(provider, taskIdx) {
  let call = 0;
  return async (url, init) => {
    call++;
    const good = { title: 'Mock title', summary: 'A mock summary long enough to pass.', key_points: ['point one', 'point two'], tags: ['mock', 'test'], category: 'article', sentiment: 'neutral', confidence: 0.8 };
    const bad = Object.assign({}, good, { category: 'blogpost' });
    const body = JSON.stringify(taskIdx % 3 === 0 && call === 1 ? bad : good);
    const chunks = body.match(/.{1,20}/g);
    const enc = new TextEncoder();
    const sse = [];
    if (provider === 'anthropic') {
      sse.push({ type: 'message_start', message: { usage: { input_tokens: 400 } } });
      chunks.forEach(c => sse.push({ type: 'content_block_delta', delta: { type: 'text_delta', text: c } }));
      sse.push({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 90 } });
    } else {
      chunks.forEach(c => sse.push({ candidates: [{ content: { parts: [{ text: c }] } }] }));
      sse.push({ candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 90 } });
    }
    const stream = new ReadableStream({ async start(ctl) { for (const e of sse) { await new Promise(r => setTimeout(r, 15)); ctl.enqueue(enc.encode('data: ' + JSON.stringify(e) + '\n\n')); } ctl.close(); } });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

const pct = (n, d) => d ? (100 * n / d).toFixed(0) + '%' : 'n/a';
const med = a => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

(async () => {
  const results = [];
  for (const t of targets) {
    if (!mock && !t.key) { console.log('skip ' + t.provider + ': no API key in env'); continue; }
    if (delayMs) console.log(`${t.provider}: pacing ${delayMs}ms between calls (--delay 0 to disable)`);
    const rows = [];
    let first = true;
    for (let r = 0; r < runs; r++) for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (!first) await sleep(delayMs);
      first = false;
      const out = await L.analyze({ provider: t.provider, model: t.model, apiKey: t.key || 'mock', note: task.note, fetch: mock ? mockFetch(t.provider, i) : undefined });
      const success = out.ok && out.data.category === task.expect;
      rows.push({ task: task.id, expect: task.expect, got: out.data && out.data.category, success, valid: out.ok, validFirstTry: out.validFirstTry, attempts: out.attempts, latencyMs: out.latencyMs, firstTokenMs: out.firstTokenMs, inTok: out.usage.inputTokens, outTok: out.usage.outputTokens, cost: out.cost, errors: out.errors });
      process.stdout.write(`${t.provider} ${task.id} ${success ? 'OK ' : out.ok ? 'WRONG' : 'FAIL'} ${out.latencyMs}ms attempts=${out.attempts}` + (!out.ok && out.errors.length ? `  — ${out.errors[0]}` : '') + `\n`);
    }
    const n = rows.length;
    results.push({ provider: t.provider, model: t.model, n,
      success: rows.filter(r => r.success).length,
      validFirst: rows.filter(r => r.validFirstTry).length,
      validFinal: rows.filter(r => r.valid).length,
      retried: rows.filter(r => r.attempts > 1).length,
      avgLatency: rows.reduce((s, r) => s + r.latencyMs, 0) / n,
      medLatency: med(rows.map(r => r.latencyMs)),
      avgFirstToken: rows.reduce((s, r) => s + (r.firstTokenMs || 0), 0) / n,
      totalCost: rows.reduce((s, r) => s + (r.cost || 0), 0),
      rows });
  }
  const dir = __dirname;
  fs.writeFileSync(path.join(dir, mock ? 'results.mock.json' : 'results.json'), JSON.stringify(results, null, 2));
  let md = '| Model | Tasks | Success (right category) | Valid JSON, 1st try | Valid JSON, after 1 retry | Retried | Avg latency | Median latency | Avg first token | Cost / task | Total cost |\n|---|---|---|---|---|---|---|---|---|---|---|\n';
  results.forEach(r => {
    md += `| ${r.model} | ${r.n} | ${pct(r.success, r.n)} | ${pct(r.validFirst, r.n)} | ${pct(r.validFinal, r.n)} | ${r.retried} | ${(r.avgLatency / 1000).toFixed(2)}s | ${(r.medLatency / 1000).toFixed(2)}s | ${Math.round(r.avgFirstToken)}ms | $${(r.totalCost / r.n).toFixed(5)} | $${r.totalCost.toFixed(4)} |\n`;
  });
  fs.writeFileSync(path.join(dir, mock ? 'RESULTS.mock.md' : 'RESULTS.md'), (mock ? '> MOCK run (no real API calls): validates the harness only.\n\n' : '') + md);
  console.log('\n' + md);
})();
