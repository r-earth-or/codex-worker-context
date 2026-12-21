# Codex Worker 上下文插件

> 本仓库是 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的官方 Worker 插件，用于接入本机 Codex。

这个仓库维护 Worker 与本机 Codex 的接入，以及可注入执行会话的[上下文回报提示](prompts/worker-context.md)。中心持有任务，Worker 负责连接，Codex 的执行 agent 处理实际工作。

## 接入范围

- 接入已授权工作区中的原生会话，返回可核对的会话引用。向中心声明这份配置实际能新开、读取、续接或执行哪些操作。
- 在创建、续接或用户显式接入时加载模板，并由 Worker 提供实际报告脚本和绑定。独立打开的既有会话要明确完成加载后，才可声明“已配置回报”。
- 当用户直接在原生会话补充要求，执行 agent 调用本地脚本，把与任务有关的变化交回中心。目录里的其他聊天只按需要和权限浏览。

## 派工与续接

`createCodexPlugin()` 返回 `id: "codex"` 的插件，接口与 Claude Code 插件对齐（`start`、`resume`、`reattach`、`attach`、`sessions`），另有 `fork`、`quota` 和 `threadPermissions`。Worker 通过本包的 `createWorkerPlugin`（`src/worker-plugin.ts`）接入它，`SUPERAGENT_CODEX_BIN`、`SUPERAGENT_CODEX_MODEL` 控制调用。中心目前还没有 `fork` 和 `quota` 的协议，Worker 暂不声明这两项能力。

- **通过 `codex app-server` 执行回合。** 派工执行每次通过 stdio JSON-RPC 启动受 Worker 生命周期管理的 `codex app-server --listen stdio://`，依次执行 `thread/start`（或 `thread/resume` / `thread/fork`）与 `turn/start`，不再依赖一次性 `codex exec`。回合结束、`turn/interrupt` 中断或异常退出时在 `finally` 中立即调用 `thread/unsubscribe` 并关闭进程，及时释放线程写锁。
- **线程 ID 由 Codex 分配。** `start` 不接受 `threadId`。插件从 `thread/start` 响应取得线程 ID，通过 `onNativeStarted(threadId)` 交给 Worker，Worker 据此改写绑定并发出 `started`。`resume` 和 `attach` 必须给出原线程，返回的线程不一致即拒绝本次运行。
- **新线程默认 auto 模式。** 即 `workspace-write` 沙箱、`approvalPolicy="on-request"`、`approvalsReviewer="auto_review"`。`permissions` 选项或 `SUPERAGENT_CODEX_SANDBOX` 可改新线程的权限。
- **续接沿用线程自己的权限。** 中心发起 `resume` / `fork` 时先通过 `thread/resume`（`excludeTurns: true`）读出线程上次的沙箱、审批策略和审核方并在同一线程设置下执行，不传覆盖字段将其退回 `config.toml` 默认值。读不到权限时直接拒绝续接。
- **进程级进展、纠偏与 ServerRequest 处理。** 插件订阅 `item/started`、`item/completed` 的工具调用与 `commentary` 阶段文本，分别通过 `onActiveTool` 与 `onProgress` 低频上报给 Worker；Watcher 下发纠偏时通过 `registerSteer` 调用原生 `turn/steer`；中止时发送 `turn/interrupt`（宽限 3 秒后关闭）。`turn/start` 携带 `outputSchema` 约束终态回复，遇到 `item/tool/requestUserInput` 或审批类 ServerRequest 时先安全答复并中断回合，转为 `question` / `blocked` 等待报告。
- **分叉与重连恢复。** `fork` 通过 App Server `thread/fork` 从已有线程分出新线程，保留历史、原线程不变。Worker 重启若带有已保存的 `threadId` 和 `turnId`，`reattach` 可通过 `thread/read` 与 `thread/turns/list` 核对并回收已完成或阻塞回合，避免无谓报错。
- **提示注入与环境隔离。** 受委派回合通过 `developerInstructions` 注入系统约定，非受委派或 `sessionBriefs` 简报约定写入持久化的任务提示。启动阶段等待受控响应（App Server 初始化），回合开始后由 Worker 15 分钟单调租约与 Watcher 定期检查兜底，不再设置插件侧硬性空闲或总时长超时。子进程环境去掉所有 `SUPERAGENT_*` 变量。

`attach` 用 `codex resume <thread>` 交互接回原线程，带上线程自己的权限并注入回报约定。Codex 的 `read-only` 沙箱会拒绝 Unix 套接字，只读线程里报告脚本需要用户批准后在沙箱外运行。

## 会话上下文

会话读取走 Codex 官方的 `codex app-server` JSON-RPC 接口，不解析磁盘文件。新版 Codex 的大部分线程历史存在 SQLite 中，已不是 rollout JSONL。插件按需启动一个共享的 app-server 进程，空闲 30 秒后退出。

| 方法 | 来源 | 说明 |
| --- | --- | --- |
| `list(workspace)` | `thread/list` | 与 Claude Code 插件相同的五个字段。标题优先用 Codex 自己的线程名，中心派发的线程显示为 `[center] <goal>`。子 agent 和 guardian 线程不列出。 |
| `threads(workspace)` | `thread/list` | 额外给出模型、来源（cli、vscode、exec）和 git 分支。 |
| `read(workspace, id, {offsetBytes, limitBytes, tail})` | `thread/items/list` | 按条目输出用户、助手、命令、文件改动、工具调用和压缩标记，跳过推理内容。`sourceFormat` 为 `codex-thread-items`，位置字段沿用公共协议的名字，但数的是线程条目而不是字节。前向读取用 `nextOffsetBytes` 翻页，`tail` 取最新内容。 |
| `outline(workspace, id)` | `thread/turns/list`、`thread/goal/get` | 线程名、首条与最近的用户提示、Codex `/goal` 目标与状态、分叉来源。 |
| `discoverWorkspaces()` | `thread/list` | 按最近使用列出仍存在的非临时工作区。 |
| `projectDocs(workspace)` | 文件系统 | README、`AGENTS.override.md`、`AGENTS.md` 等说明文件和依赖清单。 |
| `quota()` | `account/rateLimits/read` | 账号的实时用量窗口、套餐、额度和是否已达上限。同一 ChatGPT 账号的多台设备读到同一额度池。 |

每次读取先用 `thread/read` 核对线程的 `cwd` 与授权工作区一致。输出前统一脱敏。

## Worker 入口与发布

Worker 不打包本插件，而是从 npm 下载 `@cross-device-superagent/codex-worker-context`，并按 package.json 的 `superagent` 清单（`{"apiVersion": 1, "id": "codex", "entry": "dist/worker-plugin.js", "binary": "codex"}`）加载。入口 `src/worker-plugin.ts` 导出 `createWorkerPlugin(host)`，`host` 带 `apiVersion`、`command`、`model`、`sessionBriefs`、`log`。本地开发时，把 Worker 的 `SUPERAGENT_PLUGIN_PATHS` 指向本仓库目录即可，不必发布。

本插件在 Worker 的官方白名单里。Worker 只安装带 npm 来源证明（provenance）、且证明指向本仓库 GitHub 地址的版本，所以发布必须在 GitHub Actions 里用 `npm publish --provenance` 完成（`publishConfig.provenance` 已开启）。本地发布的版本没有来源证明，Worker 会拒绝。本包不能有运行时 `dependencies`，`prompts/` 必须随包发布。

## 开发与验证

在本仓运行 `npm ci` 和 `npm test`。测试用 `test/fake-codex.mjs` 模拟 `codex app-server` JSON-RPC 协议（及 `codex exec --json` 遗留行为测试），覆盖 `thread/start`/`resume`/`fork`、`turn/start`/`steer`/`interrupt`、`thread/unsubscribe` 写锁释放、`ServerRequest` 拦截、权限沿用、问题回报、`reattach`、凭据隔离、分页读取和工作区授权。与中心、Worker 的联调方法见 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的 README。

## 许可证

[Apache-2.0](LICENSE)，版权所有 © 2026 r-earth-or。

Codex 是 OpenAI 的商标。本项目是独立的开源项目，与 OpenAI 没有关联。
