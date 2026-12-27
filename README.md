# dsh-silent-completion-guard

English | [简体中文](./README.zh-CN.md)

A zero-dependency Cordis guard plugin for DeepSeek Harness (`@deepseek-ai/dsh`) that intercepts reasoning-only or whitespace-only terminal `stop` responses and rewrites them into `EMPTY_RESPONSE` errors so `dsh-llm-retry` automatically retries instead of settling an empty assistant turn into history.

---

## Bug Summary

In `@deepseek-ai/dsh@0.2.2-rc.5` (and still reproducible on `0.2.3-alpha.4` through `0.4.0-rc.1`), `dsh-llm-deepseek` (`src/translate.ts`, checking `blocks.size === 0`) and `dsh-llm-pi-ai` (`src/stream.ts`, checking `content.length === 0`) only raise `EMPTY_RESPONSE` when zero content blocks were emitted.

When a thinking model produces only a `reasoning` block (or `reasoning` plus empty/whitespace-only `text`) and stops with `end_turn`, DSH maps it to `finish: { kind: "stop" }`, writes an empty visible turn into `assistant/message`, and skips `dsh-llm-retry`. Related upstream Discussions: `#10591`, `#14334`, `#14795`, `#12673`.

> **Single Responsibility**
> This plugin strictly guards the `llm/stream` completion boundary. Context compaction thresholds and `reasoningEffort` settings remain independent host configuration concerns.

---

## Prior Art & Enhancements

Inspired by the MIT-licensed community plugin [`@argszero/dsh-silent-completion-guard`](https://github.com/argszero/dsh-silent-completion-guard), with the following standalone additions and hardening:

- **`0.2.x`–`0.4.x` compatibility (incl. prereleases)**: declares `engines.dsh: ">=0.2.1-rc.1 <0.5.0-0"`, checked against `@deepseek-ai/dsh-app-boot@0.4.0-rc.1` compatibility preflight semantics (`includePrerelease: true`) for `0.2.2-rc.5`, `0.3.0-rc.2`, `0.3.0`, `0.3.1`, `0.4.0-rc.1`, and `0.4.0` (blocking `0.5.0-alpha.1+` until re-verified).
- **Whitespace-only & empty-text edge cases**: treats `reasoning + ""`, `reasoning + whitespace`, and whitespace-only text without reasoning (`catchEmptyWithoutReasoning`) as silent completions rather than only strict `reasoning`-only stops.
- **No replay pollution**: explicitly drops `replayState` on the rewritten error chunk so failed empty attempts never enter future prompt replay.
- **Fail-open isolation**: unknown future block types, non-text extensible blocks (e.g., images), malformed/throwing chunks, `max-tokens`, `tool-calls`, `error`, and `aborted` all pass through untouched.
- **Zero runtime imports of `@deepseek-ai/*`**: loads cleanly from any DSH profile without workspace package resolution issues.
- **13 built-in unit tests**: verified with Node's native `node --test` runner, zero `npm install` needed.

---

## How It Works

1. Hooks `llm/stream` with `{ prepend: true }` and forwards every chunk immediately with zero buffering.
2. Tracks whether any deliverable content (non-whitespace `text`, `tool-call`, or non-`reasoning` extensible block) was emitted.
3. Only if the stream stayed readable, produced no deliverable content, and terminates with `finish.reason.kind === 'stop'`, replaces the terminal chunk with:
   ```js
   {
     type: 'finish',
     reason: {
       kind: 'error',
       failure: { code: 'EMPTY_RESPONSE', message: '...' }
     }
   }
   ```
4. Native `dsh-agent-loop` records the failed attempt without committing an empty `assistant/message` and hands control back to `dsh-llm-retry`.

---

## Configuration

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Set `false` to disable the guard without removing the plugin |
| `announce` | `true` | Emit a sanitized `ctx.logger.warn` log (provider/model/purpose only) on rewrite |
| `catchEmptyWithoutReasoning` | `true` | Also rewrite whitespace-only / empty `stop` responses with no `reasoning` block |

---

## Installation

### Option 1: Direct `file://` Mount in `cordis.patch.yml` (Simplest)

Add the following to your profile's `cordis.patch.yml` (replace `PATH_TO` with the directory where you placed this repository):

```yaml
- insert:
    - id: silent-completion-guard
      name: file:///PATH_TO/dsh-silent-completion-guard/lib/index.js
```

Note: `dsh-hmr` automatically reloads `cordis.patch.yml` additions/removals/config edits; if you edit `lib/index.js` directly outside `node_modules`, restart DSH or use Option 2 below.

### Option 2: Profile `node_modules` Bundle Link

Symlink or copy this directory to `PROFILE_DIR/node_modules/dsh-silent-completion-guard`, then mount it in `cordis.patch.yml` (or `dsh.profile.bundles` in profile `package.json`):

```yaml
- insert:
    - id: silent-completion-guard
      name: dsh-silent-completion-guard
```

---

## Verification

Requires Node 20+ (or Node 24) with no external packages:

```bash
node --check lib/index.js
node --test test/guard.test.mjs
```

---

## Disclosure / AI Assistance

- **AI-authored**: The code, tests, and documentation in this repository were drafted with an AI coding agent and have **not** undergone an independent line-by-line human code review.
- **Verification scope**: Verified with Node's native test runner (`node --test`, 13/13 unit tests passing), live mounting on `@deepseek-ai/dsh@0.4.0-rc.1` (Node 24), source contract inspection of `@deepseek-ai/dsh-llm-deepseek@0.4.0-rc.1` (`src/translate.ts:184`), `@deepseek-ai/dsh-llm-pi-ai@0.4.0-rc.1` (`src/stream.ts:196`), `@deepseek-ai/dsh-llm@0.4.0-rc.1` (`StreamChunk` and `llm/stream`), and `@deepseek-ai/dsh-app-boot@0.4.0-rc.1` compatibility preflight, plus earlier end-to-end stream checks on `0.3.0-rc.2`. Zero external dependencies and fail-open handling on unknown chunks. Please review `lib/index.js` (~230 lines) yourself before deploying to production.

---

## License

[MIT](./LICENSE)
