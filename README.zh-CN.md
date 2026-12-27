# dsh-silent-completion-guard

[English](./README.md) | 简体中文

专为 DeepSeek Harness（`@deepseek-ai/dsh`）编写的极简、零外部依赖 Cordis 守卫插件：当思考模型仅输出 `reasoning`（或空白文本）却以 `stop` 正常结束回合、绕过 `EMPTY_RESPONSE` 自动重试时，在 `llm/stream` 层将其改写为 `EMPTY_RESPONSE` 错误帧，交由 `dsh-llm-retry` 自动重试，避免空回合静默写入会话历史。

---

## 问题描述

在 `@deepseek-ai/dsh@0.2.2-rc.5`（以及从 `0.2.3-alpha.4` 至 `0.4.0-rc.1` 的后续版本）中，`dsh-llm-deepseek`（`src/translate.ts`，检查 `blocks.size === 0`）与 `dsh-llm-pi-ai`（`src/stream.ts`，检查 `content.length === 0`）仅在内容块数量完全为 0 时才抛出 `EMPTY_RESPONSE`。

当思考模型仅输出 `reasoning` 块（或 `reasoning` 加上空字符串 / 纯空白 `text`）后直接返回 `end_turn` 时，DSH 会按 `finish: { kind: "stop" }` 放行，把无可见内容的回合写入 `assistant/message` 并跳过 `dsh-llm-retry`。相关上游讨论参见 Discussions `#10591`、`#14334`、`#14795`、`#12673`。

> **职责边界**
> 本插件严格只守卫 `llm/stream` 层的静默空完成边界；上下文压缩阈值与 `reasoningEffort` 档位属于宿主独立配置，不在此插件职责范围内。

---

## 致谢与增量改进

设计思路参考社区 MIT 开源插件 [`@argszero/dsh-silent-completion-guard`](https://github.com/argszero/dsh-silent-completion-guard)，并做了以下独立实现与增强：

- **兼容 `0.2.x`–`0.4.x`（含 prerelease）**：声明 `engines.dsh: ">=0.2.1-rc.1 <0.5.0-0"`，已对照 `@deepseek-ai/dsh-app-boot@0.4.0-rc.1` 预检语义（`includePrerelease: true`）核验 `0.2.2-rc.5`、`0.3.0-rc.2`、`0.3.0`、`0.3.1`、`0.4.0-rc.1` 与 `0.4.0`（在复审前拦截 `0.5.0-alpha.1+`）。
- **覆盖空白文本边界**：除纯 `reasoning` 空停外，也覆盖 `reasoning + ""`、`reasoning + 纯空白` 以及无 `reasoning` 的纯空白 `stop`（可通过 `catchEmptyWithoutReasoning` 开关控制）。
- **防止污染历史回放**：改写后的 `EMPTY_RESPONSE` 帧显式丢弃 `replayState`，避免失败尝试进入后续 prompt 回放。
- **Fail-open 隔离**：对未来新增 chunk 类型、非文本扩展块（如图片）、畸形/抛错 chunk，以及 `max-tokens`、`tool-calls`、`error`、`aborted` 均原样透传，绝不误伤正常流。
- **零 `@deepseek-ai/*` 运行时依赖**：可在任意 DSH profile 中直接挂载，无工作区模块解析问题。
- **内置 13 项单测**：直接用 Node 原生 `node --test` 运行，无需 `npm install`。

---

## 工作原理

1. 以 `{ prepend: true }` 挂载 `llm/stream` 钩子，零缓冲实时透传所有上游 chunk。
2. 逐帧观察本轮是否输出了任何可交付内容（非空白 `text`、`tool-call` 或非 `reasoning` 扩展块）。
3. 仅当整条流未出现不可读/未知 chunk、未产出任何可交付内容、且终止原因为 `finish.reason.kind === 'stop'` 时，将终端帧改写为：
   ```js
   {
     type: 'finish',
     reason: {
       kind: 'error',
       failure: { code: 'EMPTY_RESPONSE', message: '...' }
     }
   }
   ```
4. 原生 `dsh-agent-loop` 收到后不会提交空 `assistant/message`，而是直接交由 `dsh-llm-retry` 执行默认退避重试。

---

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 可一键停用而不卸载插件 |
| `announce` | `true` | 触发改写时通过 `ctx.logger.warn` 记录脱敏告警（仅含 provider/model/purpose） |
| `catchEmptyWithoutReasoning` | `true` | 无 `reasoning` 块但仅含空字符串或纯空白 `text` 的 `stop` 也一并拦截 |

---

## 安装与挂载

### 方式一：在 `cordis.patch.yml` 中用 `file://` 直接挂载（最简）

在目标 profile 的 `cordis.patch.yml` 中追加以下内容（将 `PATH_TO` 替换为本仓库在本地的绝对路径）：

```yaml
- insert:
    - id: silent-completion-guard
      name: file:///PATH_TO/dsh-silent-completion-guard/lib/index.js
```

提示：`dsh-hmr` 会自动热重载 `cordis.patch.yml` 的增删改配置；若后续直接修改位于 `node_modules` 之外的 `lib/index.js` 源码，需重启 DSH 或改用方式二。

### 方式二：通过 profile `node_modules` 软链挂载

将本目录软链或复制到 `PROFILE_DIR/node_modules/dsh-silent-completion-guard`，再在 `cordis.patch.yml`（或 profile `package.json` 的 `dsh.profile.bundles`）中挂载：

```yaml
- insert:
    - id: silent-completion-guard
      name: dsh-silent-completion-guard
```

---

## 本地测试

需要 Node 20+（或 Node 24），无需安装任何外部依赖：

```bash
node --check lib/index.js
node --test test/guard.test.mjs
```

---

## 透明声明（AI 辅助编写）

- **AI 参与说明**：本仓库的代码、测试与文档由 AI 编程助手协助编写，**尚未经过独立的人工逐行代码审查**。
- **已验证边界**：已通过全部 13 项 `node --test` 单元测试、在 `@deepseek-ai/dsh@0.4.0-rc.1`（Node 24）上实机挂载运行，并对照 `dsh-llm-deepseek@0.4.0-rc.1`（`src/translate.ts:184`）、`dsh-llm-pi-ai@0.4.0-rc.1`（`src/stream.ts:196`）、`dsh-llm@0.4.0-rc.1`（`StreamChunk` 与 `llm/stream`）及 `dsh-app-boot@0.4.0-rc.1` 兼容预检核验契约（此前亦完成 `0.3.0-rc.2` 端到端联跑），零外部依赖且对未知 chunk 默认 fail-open。`lib/index.js` 全文约 230 行，建议在生产环境挂载前自行通读确认。

---

## 许可证

[MIT](./LICENSE)
