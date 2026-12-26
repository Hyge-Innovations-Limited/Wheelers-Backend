// Which model answers the bot, and what happens when it cannot. No network:
// fetch is stubbed, so this is about OUR behaviour, not the providers'.
//
//   npm -w @wheleers/api-gateway run build && node --test test/llm-provider.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { GeminiClient, toGeminiRequest } = require('../apps/api-gateway/dist/LLM/gemini.client.js');
const { createLlm, describeLlm, openRouterModels } = require('../apps/api-gateway/dist/LLM/llm.js');
const { WHATSAPP_SYSTEM_PROMPT } = require('../apps/api-gateway/dist/LLM/whatsapp-system-prompt.js');

const realFetch = global.fetch;
const realWarn = console.warn;
const cfg = { groqApiKey: 'groq-key', groqModel: 'openai/gpt-oss-120b', timeoutMs: 2000 };

const geminiSays = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const groqSays = (text) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }) });
const geminiFails = (status, retryDelay) => ({ ok: false, status, json: async () => ({ error: { message: 'nope', details: retryDelay ? [{ retryDelay }] : [] } }) });

function world(handlers) {
  const calls = [];
  global.fetch = async (url, init) => {
    const provider = String(url).includes('generativelanguage') ? 'gemini' : String(url).includes('openrouter.ai') ? 'openrouter' : 'groq';
    calls.push({ provider, url: String(url), init });
    return handlers[provider](calls.filter((c) => c.provider === provider).length);
  };
  return calls;
}

test.beforeEach(() => { console.warn = () => {}; });
test.afterEach(() => { global.fetch = realFetch; console.warn = realWarn; for (const k of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'OPENROUTER_INTENT_MODEL', 'OPENROUTER_VISION_MODEL']) delete process.env[k]; });

test('a chat history becomes what Gemini expects: one instruction, "model" turns, neighbours merged', () => {
  const { system, contents } = toGeminiRequest([
    { role: 'system', content: 'You are Wheelers.' },
    { role: 'system', content: 'What we know about this rider: home is Yaba.' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hi Timi!' },
    { role: 'user', content: 'take me home' },
    { role: 'user', content: 'now please' },
    { role: 'assistant', content: '   ' },
  ]);
  assert.equal(system, 'You are Wheelers.\n\nWhat we know about this rider: home is Yaba.');
  assert.deepEqual(contents.map((c) => [c.role, c.parts.map((p) => p.text)]), [
    ['user', ['hi']], ['model', ['Hi Timi!']], ['user', ['take me home', 'now please']],
  ]);
});

test('the key travels in a header, never in the URL', async () => {
  const calls = world({ gemini: () => geminiSays('{"intent":"cancel"}') });
  const gemini = new GeminiClient({ apiKey: 'secret-key', model: 'gemini-3.5-flash-lite', timeoutMs: 2000 });
  assert.deepEqual(await gemini.completeJson([{ role: 'user', content: 'cancel' }]), { intent: 'cancel' });
  assert.equal(calls[0].url.includes('secret-key'), false);
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'secret-key');
  assert.equal(JSON.parse(calls[0].init.body).generationConfig.responseMimeType, 'application/json');
});

test('Gemini is told not to deliberate — and a model that refuses the setting is asked again without it, once', async () => {
  // Left to think, the booking parse ran past the 6 s limit in production and the backup answered instead.
  let calls = world({ gemini: () => geminiSays('{"intent":"cancel"}') });
  const fast = new GeminiClient({ apiKey: 'k', model: 'gemini-3.8-flash', timeoutMs: 2000 });
  await fast.completeJson([{ role: 'user', content: 'x' }]);
  assert.deepEqual(JSON.parse(calls[0].init.body).generationConfig.thinkingConfig, { thinkingLevel: 'low' });

  const refusal = { ok: false, status: 400, json: async () => ({ error: { message: 'Thinking level LOW is not supported for this model.' } }) };
  calls = world({ gemini: (n) => (n === 1 ? refusal : geminiSays('{"intent":"cancel"}')) });
  const picky = new GeminiClient({ apiKey: 'k', model: 'some-model-without-thinking', timeoutMs: 2000 });
  assert.deepEqual(await picky.completeJson([{ role: 'user', content: 'x' }]), { intent: 'cancel' });
  assert.equal(JSON.parse(calls[1].init.body).generationConfig.thinkingConfig, undefined, 'the retry drops the setting');
  await picky.completeJson([{ role: 'user', content: 'y' }]);
  assert.equal(calls.length, 3, 'and the next call does not ask again');
  assert.equal(JSON.parse(calls[2].init.body).generationConfig.thinkingConfig, undefined);
});

test('without GEMINI_API_KEY nothing changes: Groq answers, Gemini is never called', async () => {
  const calls = world({ groq: () => groqSays('{"intent":"deposit"}') });
  const llm = createLlm(cfg, 'intent');
  assert.deepEqual(await llm.completeJson([{ role: 'user', content: 'top up' }]), { intent: 'deposit' });
  assert.deepEqual(calls.map((c) => c.provider), ['groq']);
  assert.match(describeLlm(cfg), /^Groq only/);
});

test('with the key, Gemini answers and Groq is left alone — small model for intent, larger for the rest', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  const calls = world({ gemini: () => geminiSays('{"intent":"cancel"}') });
  await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'x' }]);
  await createLlm(cfg, 'main').completeJson([{ role: 'user', content: 'x' }]);
  assert.deepEqual(calls.map((c) => c.provider), ['gemini', 'gemini']);
  assert.match(calls[0].url, /gemini-3\.5-flash-lite:generateContent$/);
  assert.match(calls[1].url, /gemini-3\.8-flash:generateContent$/);
  assert.match(describeLlm(cfg), /^Gemini .*Groq backup/);
  assert.equal(describeLlm(cfg).includes('g-key'), false, 'the boot log never carries a key');
});

test('Gemini down, refused, or silent → Groq answers the same question', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  for (const failure of [() => geminiFails(503), () => geminiFails(429, '30s'), () => geminiSays(''), () => { throw new Error('network'); }]) {
    const calls = world({ gemini: failure, groq: () => groqSays('{"intent":"withdraw"}') });
    assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'cash out' }]), { intent: 'withdraw' });
    assert.equal(calls.at(-1).provider, 'groq');
  }
});

test('a short rate-limit wait is simply waited out; Groq is not bothered', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  const calls = world({ gemini: (n) => (n === 1 ? geminiFails(429, '0.05s') : geminiSays('{"intent":"cancel"}')), groq: () => groqSays('{}') });
  assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'x' }]), { intent: 'cancel' });
  assert.deepEqual(calls.map((c) => c.provider), ['gemini', 'gemini']);
});

test('with no backup configured, a Gemini failure surfaces so the caller\'s own fallback runs', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  world({ gemini: () => geminiFails(500) });
  await assert.rejects(createLlm({ ...cfg, groqApiKey: undefined }, 'intent').completeJson([{ role: 'user', content: 'x' }]), /nope/);
});

test('photos go to Gemini inline — no separate vision model', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  const calls = world({ gemini: () => geminiSays('{"isRealPerson":true}') });
  const verdict = await createLlm(cfg, 'main').completeVisionJson('Is this a selfie?', Buffer.from('jpegbytes'), 'image/jpeg');
  assert.deepEqual(verdict, { isRealPerson: true });
  const parts = JSON.parse(calls[0].init.body).contents[0].parts;
  assert.deepEqual(parts[1].inlineData, { mimeType: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') });
});

test('the bot knows who it is, whoever is answering', () => {
  assert.match(WHATSAPP_SYSTEM_PROMPT, /Your name is \*Wheelers\*/);
  assert.match(WHATSAPP_SYSTEM_PROMPT, /created by \*Hyge Innovations\*/);
  assert.match(WHATSAPP_SYSTEM_PROMPT, /Never say you are Gemini, Google, ChatGPT/);
  assert.doesNotMatch(WHATSAPP_SYSTEM_PROMPT, /Wheelers Bot/);
});


// OpenRouter first (Timi, 26 Dec 2026), Gemini and Groq behind it; its errors never reach a rider.
const orSays = (text) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }) });

test('with OPENROUTER_API_KEY, OpenRouter answers first and the others are left alone; the key is in a header, never the URL or the log', async () => {
  process.env.OPENROUTER_API_KEY = 'or-key';
  process.env.GEMINI_API_KEY = 'g-key';
  process.env.OPENROUTER_MODEL = 'openai/gpt-6-luna';
  process.env.OPENROUTER_INTENT_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
  const calls = world({ openrouter: () => orSays('```json\n{"intent":"cancel"}\n```') });
  assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'x' }]), { intent: 'cancel' }, 'fenced JSON is read');
  assert.equal(await createLlm(cfg, 'main').complete([{ role: 'user', content: 'hi' }]), '```json\n{"intent":"cancel"}\n```');
  assert.deepEqual(calls.map((c) => c.provider), ['openrouter', 'openrouter']);
  const [intent, main] = calls.map((c) => JSON.parse(c.init.body));
  assert.equal(intent.model, 'deepseek/deepseek-v4.1-flash-1214', 'the small model for intent');
  assert.equal(main.model, 'openai/gpt-6-luna');
  assert.deepEqual(intent.response_format, { type: 'json_object' });
  assert.equal(main.response_format, undefined, 'plain words for a chat reply');
  assert.deepEqual(intent.provider, { require_parameters: true }, 'only providers that keep JSON mode');
  assert.deepEqual(intent.reasoning, { effort: 'low', exclude: true });
  assert.equal(calls[0].init.headers.authorization, 'Bearer or-key');
  assert.ok(!calls[0].url.includes('or-key'));
  assert.match(describeLlm(cfg), /^OpenRouter \(openai\/gpt-6-luna \/ deepseek\/deepseek-v4\.1-flash-1214\), then Gemini .*Groq backup/);
  assert.ok(!describeLlm(cfg).includes('or-key'));
});

test('OpenRouter out of credit, refusing with a 200, timing out, or silent → Gemini answers; with no Gemini, Groq', async () => {
  process.env.OPENROUTER_API_KEY = 'or-key';
  const failures = [
    () => ({ ok: false, status: 402, json: async () => ({ error: { message: 'Insufficient credits' } }) }),
    () => ({ ok: true, status: 200, json: async () => ({ error: { message: 'Provider returned error', code: 502 } }) }),
    () => ({ ok: true, status: 200, json: async () => ({ choices: [{ error: { message: 'upstream failed' }, message: { content: null } }] }) }),
    () => { throw new Error('This operation was aborted'); },
    () => orSays(''),
  ];
  for (const fail of failures) {
    process.env.GEMINI_API_KEY = 'g-key';
    let calls = world({ openrouter: fail, gemini: () => geminiSays('{"intent":"deposit"}') });
    assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'top up' }]), { intent: 'deposit' });
    assert.deepEqual(calls.map((c) => c.provider), ['openrouter', 'gemini']);
    delete process.env.GEMINI_API_KEY;
    calls = world({ openrouter: fail, groq: () => groqSays('Hi! Where are you headed?') });
    assert.equal(await createLlm(cfg, 'main').complete([{ role: 'user', content: 'hi' }]), 'Hi! Where are you headed?');
    assert.deepEqual(calls.map((c) => c.provider), ['openrouter', 'groq']);
  }
});

test('when every model fails, nothing of OpenRouter\'s error is answered: the call fails and the caller sends its own reply', async () => {
  process.env.OPENROUTER_API_KEY = 'or-key';
  world({ openrouter: () => ({ ok: false, status: 402, json: async () => ({ error: { message: 'Insufficient credits' } }) }), groq: () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'groq down' } }) }) });
  await assert.rejects(createLlm(cfg, 'main').complete([{ role: 'user', content: 'hi' }]));
  const onlyOr = { ...cfg, groqApiKey: undefined };
  world({ openrouter: () => ({ ok: false, status: 402, json: async () => ({ error: { message: 'Insufficient credits' } }) }) });
  await assert.rejects(createLlm(onlyOr, 'main').complete([{ role: 'user', content: 'hi' }]), /OpenRouter 402/);
});

test('a photo goes to OpenRouter inline, to the vision model', async () => {
  process.env.OPENROUTER_API_KEY = 'or-key';
  process.env.OPENROUTER_VISION_MODEL = 'qwen/qwen4-35b-a3b';
  const calls = world({ openrouter: () => orSays('{"match":true}') });
  assert.deepEqual(await createLlm(cfg, 'main').completeVisionJson('Same person?', Buffer.from('img'), 'image/jpeg'), { match: true });
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, 'qwen/qwen4-35b-a3b');
  assert.equal(sent.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,aW1n');
});

test('a model no provider takes a setting for (404 "requested parameters") is asked again with less, and the level that answered is kept; the defaults are the bench\'s picks', async () => {
  process.env.OPENROUTER_API_KEY = 'or-key';
  process.env.OPENROUTER_MODEL = 'test/no-thinking-setting';
  const refused = { ok: false, status: 404, json: async () => ({ error: { message: 'No endpoints found that can handle the requested parameters.' } }) };
  const calls = world({ openrouter: (n) => (JSON.parse(calls.at(-1).init.body).reasoning ? refused : orSays('{"intent":"cancel"}')) });
  assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'x' }]), { intent: 'cancel' });
  const [first, second] = calls.map((c) => JSON.parse(c.init.body));
  assert.ok(first.reasoning && !second.reasoning, 'asked again without the thinking setting');
  assert.deepEqual(second.response_format, { type: 'json_object' }, 'JSON mode kept');
  assert.deepEqual(second.provider, { require_parameters: true });
  await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'y' }]);
  assert.equal(calls.length, 3, 'the next call goes straight to what answered');
  assert.equal(JSON.parse(calls[2].init.body).reasoning, undefined);

  // Refused even then: no setting required at all.
  process.env.OPENROUTER_MODEL = 'test/nothing-required';
  const bare = world({ openrouter: () => (JSON.parse(bare.at(-1).init.body).provider ? refused : orSays('```json\n{"ok":true}\n```')) });
  assert.deepEqual(await createLlm(cfg, 'intent').completeJson([{ role: 'user', content: 'x' }]), { ok: true });
  assert.equal(bare.length, 3);
  assert.equal(JSON.parse(bare[2].init.body).response_format, undefined);

  delete process.env.OPENROUTER_MODEL;
  assert.deepEqual(openRouterModels(), { main: 'anthropic/claude-haiku-5.5', intent: 'qwen/qwen4-35b-a3b', vision: 'anthropic/claude-haiku-5.5' }, 'the bench\'s picks');
  process.env.OPENROUTER_MODEL = 'some/model';
  assert.equal(openRouterModels().intent, 'some/model', 'one model set: it does both, as before');
});
