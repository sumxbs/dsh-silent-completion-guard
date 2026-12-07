/**
 * Guard plugin for DeepSeek Harness (`llm/stream`): turns a reasoning-only or
 * whitespace-only terminal `stop` chunk into an `EMPTY_RESPONSE` error chunk
 * so `dsh-agent-loop` and `dsh-llm-retry` retry instead of silently settling
 * an empty turn into durable history.
 *
 * Intentionally zero-dependency and runtime-free of `@deepseek-ai/*` module
 * specifiers so it loads cleanly from any DSH profile.
 *
 * @module dsh-silent-completion-guard
 */

const name = 'silent-completion-guard';
const inject = ['llm'];
const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE';

/**
 * Check whether a value is a string containing at least one non-whitespace char.
 * @param {unknown} value
 * @returns {boolean}
 */
function hasNonWhitespace(value) {
  return typeof value === 'string' && /\S/.test(value);
}

/**
 * Create a per-stream chunk observer that tracks whether any deliverable
 * content (non-whitespace text, tool calls, or extensible non-reasoning blocks)
 * was emitted before `finish`. Fails open (`unreadable = true`) on unknown or
 * malformed chunks.
 */
function createSilentStopDetector() {
  let hasDeliverable = false;
  let sawReasoning = false;
  let unreadable = false;

  function observeBlockStart(chunk) {
    if (typeof chunk.blockType !== 'string') {
      unreadable = true;
    } else if (chunk.blockType === 'reasoning') {
      sawReasoning = true;
    } else if (chunk.blockType !== 'text') {
      hasDeliverable = true;
    }
  }

  function observeBlockEnd(chunk) {
    const { block } = chunk;
    if (typeof block !== 'object' || block === null || typeof block.type !== 'string') {
      unreadable = true;
      return;
    }
    if (block.type === 'reasoning') {
      sawReasoning = true;
    } else if (block.type === 'text') {
      if (typeof block.text !== 'string') unreadable = true;
      else if (hasNonWhitespace(block.text)) hasDeliverable = true;
    } else {
      hasDeliverable = true;
    }
  }

  function observe(chunk) {
    if (typeof chunk !== 'object' || chunk === null) {
      unreadable = true;
      return;
    }
    switch (chunk.type) {
      case 'block-start':
        observeBlockStart(chunk);
        return;
      case 'text-delta':
        if (typeof chunk.text !== 'string') unreadable = true;
        else if (hasNonWhitespace(chunk.text)) hasDeliverable = true;
        return;
      case 'reasoning-delta':
        if (typeof chunk.text !== 'string') unreadable = true;
        else if (chunk.text.length > 0) sawReasoning = true;
        return;
      case 'tool-call-delta':
        hasDeliverable = true;
        return;
      case 'block-end':
        observeBlockEnd(chunk);
        return;
      case 'usage':
      case 'finish':
        return;
      default:
        // Unknown future chunk types fail open to avoid false EMPTY_RESPONSE rewrites.
        unreadable = true;
    }
  }

  return {
    /** @param {unknown} chunk */
    push(chunk) {
      try {
        observe(chunk);
      } catch {
        unreadable = true;
      }
    },
    get state() {
      return { hasDeliverable, sawReasoning, unreadable };
    },
    /**
     * @param {boolean} [catchEmptyWithoutReasoning=true]
     * @returns {boolean}
     */
    isSilentStop(catchEmptyWithoutReasoning = true) {
      return !unreadable && !hasDeliverable && (sawReasoning || catchEmptyWithoutReasoning);
    },
  };
}

/**
 * Determine whether `chunk` is a terminal `stop` finish for an undeliverable stream.
 * @param {unknown} chunk
 * @param {ReturnType<typeof createSilentStopDetector>} detector
 * @param {{ catchEmptyWithoutReasoning?: boolean }} [options]
 * @returns {boolean}
 */
function qualifiesAsSilentStop(chunk, detector, options = {}) {
  try {
    if (typeof chunk !== 'object' || chunk === null) return false;
    if (chunk.type !== 'finish') return false;
    const { reason } = chunk;
    if (typeof reason !== 'object' || reason === null) return false;
    if (reason.kind !== 'stop') return false;
    return detector.isSilentStop(options?.catchEmptyWithoutReasoning !== false);
  } catch {
    return false;
  }
}

/**
 * Build the replacement terminal error chunk carrying `EMPTY_RESPONSE`.
 * Replay state is intentionally omitted so failed attempts cannot enter replay.
 * @param {boolean} sawReasoning
 */
function emptyResponseFinish(sawReasoning) {
  const message = sawReasoning
    ? 'Model stopped normally after emitting only reasoning and no visible text or tool calls'
    : 'Model stopped normally without emitting any visible text or tool calls';
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: EMPTY_RESPONSE_CODE,
        message,
      },
    },
  };
}

/**
 * Stream wrapper forwarding every upstream chunk immediately as it arrives,
 * rewriting only a qualifying silent `stop` finish chunk.
 * @param {AsyncIterable<any>} stream
 * @param {{ catchEmptyWithoutReasoning?: boolean, onRewrite?: (chunk: any, state: any) => void }} [options]
 */
async function* guardStream(stream, options = {}) {
  const detector = createSilentStopDetector();
  const onRewrite = options?.onRewrite;
  for await (const chunk of stream) {
    detector.push(chunk);
    if (qualifiesAsSilentStop(chunk, detector, options)) {
      const replacement = emptyResponseFinish(detector.state.sawReasoning);
      if (typeof onRewrite === 'function') {
        try {
          onRewrite(replacement, detector.state);
        } catch {
          // Observability must never abort or alter the model stream.
        }
      }
      yield replacement;
      continue;
    }
    yield chunk;
  }
}

/**
 * Cordis plugin entrypoint mounting the guard on `llm/stream` with `prepend: true`.
 * @param {any} ctx
 * @param {{ enabled?: boolean, announce?: boolean, catchEmptyWithoutReasoning?: boolean }} [config]
 */
function apply(ctx, config = {}) {
  if (config?.enabled === false) {
    return { enabled: false, stats: () => ({ rewrites: 0 }) };
  }
  const announce = config?.announce !== false;
  const catchEmptyWithoutReasoning = config?.catchEmptyWithoutReasoning !== false;
  const stats = { rewrites: 0 };

  ctx.on(
    'llm/stream',
    (options, next) =>
      guardStream(next(), {
        catchEmptyWithoutReasoning,
        onRewrite: (_chunk, state) => {
          stats.rewrites += 1;
          if (!announce) return;
          const provider = String(options?.provider ?? 'unknown');
          const model = String(options?.model ?? 'unknown');
          const purpose = options?.purpose ? ` (purpose=${String(options.purpose)})` : '';
          const kind = state.sawReasoning ? 'reasoning-only' : 'empty-output';
          ctx.logger?.warn?.(
            `${name}: rewrote ${kind} stop to ${EMPTY_RESPONSE_CODE} for ${provider}/${model}${purpose}`,
          );
        },
      }),
    { prepend: true },
  );

  return { enabled: true, stats: () => ({ ...stats }) };
}

export {
  name,
  inject,
  EMPTY_RESPONSE_CODE,
  createSilentStopDetector,
  qualifiesAsSilentStop,
  emptyResponseFinish,
  guardStream,
  apply,
};

export default { name, inject, apply };
