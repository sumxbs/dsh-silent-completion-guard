import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pluginDefault, {
  name,
  inject,
  EMPTY_RESPONSE_CODE,
  createSilentStopDetector,
  qualifiesAsSilentStop,
  emptyResponseFinish,
  guardStream,
  apply,
} from '../lib/index.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function* chunksOf(list) {
  for (const item of list) yield item;
}

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

test('1. reasoning-only + stop -> rewritten to EMPTY_RESPONSE, preceding chunks preserved, replayState dropped', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Let me think carefully...' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Let me think carefully...' } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 42, totalTokens: 142 } },
    {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: { response: { kind: 'deepseek-messages', version: 1 }, blocks: [{ type: 'reasoning', signature: 'sig-1' }] },
    },
  ];

  let callbackState = null;
  const output = await collect(
    guardStream(chunksOf(input), {
      onRewrite: (_chunk, state) => {
        callbackState = state;
      },
    }),
  );

  assert.equal(output.length, input.length);
  assert.deepEqual(output.slice(0, 4), input.slice(0, 4));
  const terminal = output.at(-1);
  assert.equal(terminal.type, 'finish');
  assert.equal(terminal.reason.kind, 'error');
  assert.equal(terminal.reason.failure.code, EMPTY_RESPONSE_CODE);
  assert.equal('replayState' in terminal, false);
  assert.deepEqual(callbackState, { hasDeliverable: false, sawReasoning: true, unreadable: false });
});

test('2. reasoning + empty text ("") + stop -> rewritten to EMPTY_RESPONSE', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Thinking...' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Thinking...' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { any: true } },
  ];

  const output = await collect(guardStream(chunksOf(input)));
  const terminal = output.at(-1);
  assert.equal(terminal.reason.kind, 'error');
  assert.equal(terminal.reason.failure.code, EMPTY_RESPONSE_CODE);
  assert.equal('replayState' in terminal, false);
});

test('3. reasoning + whitespace-only text + stop -> rewritten to EMPTY_RESPONSE', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Thinking...' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Thinking...' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '\n  ' },
    { type: 'text-delta', index: 1, text: '\t ' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '\n  \t ' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];

  const output = await collect(guardStream(chunksOf(input)));
  assert.equal(output.at(-1).reason.kind, 'error');
  assert.equal(output.at(-1).reason.failure.code, EMPTY_RESPONSE_CODE);
});

test('4. whitespace-only text without reasoning + stop -> rewritten by default, preserved when catchEmptyWithoutReasoning=false', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: ' \n\t ' },
    { type: 'block-end', index: 0, block: { type: 'text', text: ' \n\t ' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { keep: 1 } },
  ];

  const rewritten = await collect(guardStream(chunksOf(input)));
  assert.equal(rewritten.at(-1).reason.kind, 'error');
  assert.equal(rewritten.at(-1).reason.failure.code, EMPTY_RESPONSE_CODE);

  const passthrough = await collect(guardStream(chunksOf(input), { catchEmptyWithoutReasoning: false }));
  assert.deepEqual(passthrough, input);
});

test('5. reasoning + visible text + stop -> untouched including replayState', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Analyzing...' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Analyzing...' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'Here is the answer.' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'Here is the answer.' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { intact: true } },
  ];

  let rewrote = false;
  const output = await collect(guardStream(chunksOf(input), { onRewrite: () => { rewrote = true; } }));
  assert.equal(rewrote, false);
  assert.deepEqual(output, input);
});

test('6. reasoning + tool-call (tool-calls and stop) -> untouched', async () => {
  const withToolCallsReason = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Need bash' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Need bash' } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'bash', argumentsDelta: '{"cmd":"ls"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { intact: true } },
  ];
  assert.deepEqual(await collect(guardStream(chunksOf(withToolCallsReason))), withToolCallsReason);

  const withStopReason = [
    ...withToolCallsReason.slice(0, -1),
    { type: 'finish', reason: { kind: 'stop' }, replayState: { intact: true } },
  ];
  assert.deepEqual(await collect(guardStream(chunksOf(withStopReason))), withStopReason);
});

test('7. reasoning-only + max-tokens -> untouched', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Very long reasoning hit token cap' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Very long reasoning hit token cap' } },
    { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { maxCap: true } },
  ];
  const output = await collect(guardStream(chunksOf(input)));
  assert.deepEqual(output, input);
});

test('8. existing error / aborted finish chunks -> untouched', async () => {
  const errStream = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } },
  ];
  const abortStream = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } },
  ];
  assert.deepEqual(await collect(guardStream(chunksOf(errStream))), errStream);
  assert.deepEqual(await collect(guardStream(chunksOf(abortStream))), abortStream);
});

test('9. non-text, non-reasoning extensible block (image) + stop -> fail-open, untouched', async () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'image' },
    { type: 'block-end', index: 0, block: { type: 'image', url: 'data:image/png;base64,AA==' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { img: true } },
  ];
  const output = await collect(guardStream(chunksOf(input)));
  assert.deepEqual(output, input);
});

test('10. malformed / null / throwing chunk -> fail-open, does not crash stream', async () => {
  const throwingChunk = {};
  Object.defineProperty(throwingChunk, 'type', {
    enumerable: true,
    get() {
      throw new Error('poison getter');
    },
  });

  const input = [
    null,
    { type: 'future-unknown-chunk', payload: 123 },
    throwingChunk,
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'finish', reason: { kind: 'stop' } },
  ];

  let rewrote = false;
  const output = await collect(guardStream(chunksOf(input), { onRewrite: () => { rewrote = true; } }));
  assert.equal(rewrote, false);
  assert.equal(output.length, input.length);
  assert.equal(output[0], null);
  assert.deepEqual(output.at(-1), { type: 'finish', reason: { kind: 'stop' } });
});

test('11. early consumer break triggers upstream generator finally cleanup', async () => {
  let cleanedUp = false;
  async function* upstream() {
    try {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' };
      yield { type: 'reasoning-delta', index: 0, text: 'part 1' };
      yield { type: 'reasoning-delta', index: 0, text: 'part 2' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } finally {
      cleanedUp = true;
    }
  }

  for await (const chunk of guardStream(upstream())) {
    if (chunk.type === 'reasoning-delta') break;
  }
  assert.equal(cleanedUp, true);
});

test('12. apply(ctx, config) registers llm/stream with prepend, tracks stats, respects flags, isolates throwing logger', async () => {
  const registrations = [];
  const warnings = [];
  const fakeCtx = {
    on(event, listener, options) {
      registrations.push({ event, listener, options });
      return () => {};
    },
    logger: {
      warn(msg) {
        warnings.push(msg);
      },
    },
  };

  // Disabled mode
  const disabledHandle = apply(fakeCtx, { enabled: false });
  assert.equal(disabledHandle.enabled, false);
  assert.deepEqual(disabledHandle.stats(), { rewrites: 0 });
  assert.equal(registrations.length, 0);

  // Active mode
  const handle = apply(fakeCtx);
  assert.equal(handle.enabled, true);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].event, 'llm/stream');
  assert.deepEqual(registrations[0].options, { prepend: true });

  const silentAttempt = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'only thought' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'only thought' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const out = await collect(
    registrations[0].listener(
      { provider: 'deepseek-official', model: 'deepseek-flash', purpose: 'chat' },
      () => chunksOf(silentAttempt),
    ),
  );
  assert.equal(out.at(-1).reason.failure.code, EMPTY_RESPONSE_CODE);
  assert.deepEqual(handle.stats(), { rewrites: 1 });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /deepseek-official\/deepseek-flash/);
  assert.match(warnings[0], /reasoning-only/);

  // announce: false suppresses logger.warn
  const quietCtx = {
    on(event, listener, options) {
      registrations.push({ event, listener, options });
    },
    logger: {
      warn() {
        throw new Error('should not be called');
      },
    },
  };
  const quietHandle = apply(quietCtx, { announce: false });
  await collect(registrations.at(-1).listener({ provider: 'p', model: 'm' }, () => chunksOf(silentAttempt)));
  assert.deepEqual(quietHandle.stats(), { rewrites: 1 });

  // Throwing logger.warn is isolated
  const throwingLoggerCtx = {
    on(event, listener, options) {
      registrations.push({ event, listener, options });
    },
    logger: {
      warn() {
        throw new Error('logger boom');
      },
    },
  };
  const throwingHandle = apply(throwingLoggerCtx);
  const isolatedOut = await collect(
    registrations.at(-1).listener({ provider: 'p', model: 'm' }, () => chunksOf(silentAttempt)),
  );
  assert.equal(isolatedOut.at(-1).reason.failure.code, EMPTY_RESPONSE_CODE);
  assert.deepEqual(throwingHandle.stats(), { rewrites: 1 });
});

test('13. manifest & zero-dependency invariants and helper exports', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
  const libSource = fs.readFileSync(path.join(pkgRoot, 'lib/index.js'), 'utf8');

  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.engines && typeof pkg.engines.dsh === 'string' && pkg.engines.dsh.length > 0);
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(/^\s*import\b/m.test(libSource), false);

  assert.equal(name, 'silent-completion-guard');
  assert.deepEqual(inject, ['llm']);
  assert.equal(pluginDefault.name, name);
  assert.deepEqual(pluginDefault.inject, inject);
  assert.equal(pluginDefault.apply, apply);

  const detector = createSilentStopDetector();
  assert.equal(qualifiesAsSilentStop({ type: 'finish', reason: { kind: 'stop' } }, detector), true);
  const errChunk = emptyResponseFinish(false);
  assert.equal(errChunk.reason.failure.code, EMPTY_RESPONSE_CODE);
});
