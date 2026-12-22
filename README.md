# dsh-compact-suite

把 DeepSeek Harness（DSH）里几种压缩/归档插件留下的**原文**统一起来，提供一套只读的「搜 → 精确读回 → 审计」工具。

它**不抢压缩引擎**：不注册 compaction 钩子、不修改会话、不写索引文件、不联网、不常驻后台，可以和 `dsh-live-compact`、`dsh-compaction-weave`、`dsh-ctx-slim` 以及内置的 tool-result-pruner / image-offload / command-compact 同时启用。

English summary: one read-only DSH plugin that searches and reads back every compaction archive (weave, Live Compact, log-prune), recalls the current session by seq, and audits summary/prune anchors and archive coverage. Zero dependencies, no background work, no index files, no writes.

## 统一了什么

| 来源 | 以前谁提供 | 现在能做什么 |
| --- | --- | --- |
| `weave`（compaction-weave） | 原插件自己的 history 工具 | 按关键词搜归档事件、按 `weave:<会话目录>/<文件>#<seq>` 精确读回、校验 span 数量 |
| `spine`（Live Compact 影子层） | `live_compact_context` | 搜 `ingress-*` / `raw-*` / `cut-*` / `fold-*` 原文，按 ref 读回；审计 `spine-cuts.jsonl` 的省 token 记录 |
| `logprune`（log-prune 归档） | `log_prune_search` / `log_prune_read` | 流式解压 zstd 归档（多帧也支持）后检索、按 `logprune:<文件>#<seq>` 读回，读取 `.seqs.json` 区间 |
| `session`（当前会话） | dsh-recollection / dsh-ctx-slim | 在**当前会话完整事件流**里搜（含已被压缩/收起的旧轮），按 `session:<seq>` 或 `session:<起>-<止>` 读回原文 |
| 压缩锚点 | dsh-lcm / dsh-clm / weave 的摘要审计 | 列出 `compaction/summary`、`compaction/prune` 锚点、被折叠的 seq 区间、缺原文检查、归档覆盖检查 |

## 三个工具

### `compact_search`

一次传 1–8 个关键词，一次流式扫描所有本地归档，按 BM25F 排序返回命中（带不透明 `ref`）。

```json
{
  "queries": ["小满 退出", "压缩插件"],
  "source": "all",
  "session": "可选：按 session id 子串过滤",
  "limit": 5,
  "snippetChars": 160
}
```

`source` 可选 `all | weave | spine | logprune | session`。中文按 2/3 字切词，英文按整词；不需要预先建索引。

### `compact_read`

把 `compact_search` 返回的 `ref` 原文读回来。

- `ref`: `weave:...` / `spine:...` / `logprune:...` / `session:12` / `session:12-30`
- `query`: 可选，围绕第一次命中截取窗口
- `offset` / `limit` / `maxChars`: 按行或按字符控制输出大小（默认最多 4000 字符）

### `compact_audit`

- `action: "anchors"`（默认）：当前会话的摘要/裁剪锚点、缺原文检查、归档覆盖情况，以及 weave / Live Compact / log-prune 的清单。
- `action: "status"`：归档根目录与文件数量。
- `limit`：每段最多返回多少条。

## 安装

要求 Node.js ≥ 22.19（用到内置 zstd 流式解压）和 DSH ≥ 0.2/0.3。零运行时依赖。

### 方式 A：本地目录（推荐）

```sh
dsh plugin --profile web add file:/root/workspace/dsh-compact-suite
# 或在插件设置页里添加本地插件
```

然后重启 DSH 引擎（或按你的客户端方式重载插件）。

### 方式 B：从 GitHub

```sh
dsh plugin --profile web add github:lmrzdklm/dsh-compact-suite
# 或 npm 发布后：dsh plugin --profile web add dsh-compact-suite
```

### 配置（可选）

默认自动找 `$DSH_HOME`（未设置时为 `~/.dsh`）下的目录，一般不用配。归档不在默认位置时，在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- insert:
    - id: compact-suite
      name: 'dsh-compact-suite'
      config:
        weaveDir: '/path/to/dsh-compaction-weave'
        spineDir: '/path/to/compaction-spine/shadow'
        logpruneDir: '/path/to/日志存档'
        sessionsDir: '/path/to/sessions'
        maxReadChars: 4000
```

## 为什么占用小

- 零 npm 依赖，只有 `node:` 内置模块；整个插件只有 4 个源码文件。
- 没有后台定时器、没有数据库、没有索引/缓存文件；每次工具调用现扫现搜，用完即释放。
- 流式读文件，不会把整份归档一次性读进内存；分词直接计数，不生成大 token 数组。
- 只注册 3 个工具，`compact_search` 的批量查询一次扫描算完，减少往返上下文。
- 读回有字符上限（默认 4000，最大 20000），输出有 12000 字符上限。

## 安全与边界

- **只读**：不 append 会话事件、不写归档、不改配置、不发网络请求。
- 所有 `ref` 都会校验路径段，拒绝 `..`、斜杠和未知目标；读文件都限定在配置的归档根目录内。
- 只支持本机归档（工具声明 `host: 'independent'`），不跨执行主机。
- 支持的是当前已知格式：weave、Live Compact 影子层、log-prune `.日志`/`.jsonl`、DSH 会话 `.jsonl[.zstd]`；格式升级后可能需要在 `lib/sources.js` 里加适配。
- 当前会话事件优先从内存 `session.snapshotEvents()` 取；取不到或看起来不完整时回退到 `$DSH_HOME/sessions/**/session*.jsonl.zstd`。

## 开发与测试

```sh
npm test        # 8 个单测：分词、事件抽取、四类归档搜索/读回、会话回退、锚点审计、插件注册
npm run check   # 语法检查
```

## License

MIT
