# dsh-compact-suite

一个给 DeepSeek Harness（DSH）用的**单包压缩插件**：包里自带 Live Compact 压缩引擎，并把以前几种压缩插件留下的原文统一成一套只读的「搜 → 精确读回 → 审计」工具。

English summary: one DSH plugin bundle that bundles the Live Compact compression engine together with read-only search, exact readback and anchor audit across weave, Live Compact, log-prune archives and the current session. Zero extra runtime dependencies beyond the bundled engine, no index files, no background daemon, no writes to archives.

## 包里有什么

一个 bundle，只选这一个插件：

- **压缩引擎**：Live Compact（`dsh-live-compact`），负责边跑边压、长输出落影子层、前缀缓存友好。
- **三个只读工具**：`compact_search` / `compact_read` / `compact_audit`。

同一时刻只运行这一个压缩引擎，不与其他压缩引擎（weave、lcm、clm 等）同时抢槽位。

## 统一了哪些原文来源

| 来源 | 现在能做什么 |
| --- | --- |
| `weave`（compaction-weave） | 搜归档事件、按 `weave:<会话目录>/<文件>#<seq>` 精确读回、校验 span 数量 |
| `spine`（Live Compact 影子层） | 搜 `ingress-*` / `raw-*` / `cut-*` / `fold-*` 原文、按 ref 读回、审计 `spine-cuts.jsonl` |
| `logprune`（log-prune 归档） | 流式解压 zstd 归档（支持多帧）后检索、按 `logprune:<文件>#<seq>` 读回、读取 `.seqs.json` 区间 |
| `session`（当前会话） | 在当前会话完整事件流里搜（含已被压缩/收起的旧轮），按 `session:<seq>` / `session:<起>-<止>` 读回 |
| 压缩锚点 | 列出 `compaction/summary`、`compaction/prune` 锚点、被折叠的 seq 区间、缺原文检查、归档覆盖检查 |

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

`source` 可选 `all | weave | spine | logprune | session`。中文按 2/3 字切词，英文按整词；不建索引。

### `compact_read`

把 `compact_search` 返回的 `ref` 原文读回来。

- `ref`: `weave:...` / `spine:...` / `logprune:...` / `session:12` / `session:12-30`
- `query`: 可选，围绕第一次命中截取窗口
- `offset` / `limit` / `maxChars`: 按行或按字符控制输出大小（默认最多 4000 字符）

### `compact_audit`

- `action: "anchors"`（默认）：当前会话的摘要/裁剪锚点、缺原文检查、归档覆盖情况，以及 weave / Live Compact / log-prune 的清单；每条锚点带证据等级（日志原文 / 归档原文 / 缺失）和把握度。
- **改判留痕**：如果后来的摘要覆盖了同一段原文范围，会标出 `被后来摘要 #seq 覆盖` 并统计改判数量；旧摘要仍保留在结果里可对照。
- `action: "status"`：归档根目录与文件数量。
- `limit`：每段最多返回多少条。

## 安装

要求 Node.js ≥ 22.19、DSH ≥ 0.2/0.3。

```sh
dsh plugin --profile web add file:/root/workspace/dsh-compact-suite
# 或从 GitHub:
dsh plugin --profile web add github:lmrzdklm/dsh-compact-suite
```

如果 profile 里原来单独选了 `dsh-live-compact`，**把它的 bundle 勾选去掉**，只保留 `dsh-compact-suite`；`dsh-live-compact` 会作为本包的依赖自动安装，由本包的 `compaction-spine` 入口加载。然后重启/重载引擎。

### 配置（可选）

默认自动找 `$DSH_HOME`（未设置时为 `~/.dsh`）下的目录。归档不在默认位置时，在 profile 的 `cordis.patch.yml` 里覆盖 `compact-suite` 的 config：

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

## 从 Humanlike_Memory / Humanlike_Personality 借来的三点

1. **检索结果去重 + 输出总预算**：同一件事只出现一次，总量不够时丢掉低优先级结果（对应 Humanlike_Memory 的「重合收口 / 注入总预算」）。
2. **证据分级 + 敢说不知道**：每条命中和锚点都标明来源等级与把握度；没找到证据时直接说没有，不硬凑。
3. **改判留痕**：摘要覆盖了同一段原文时，标出被哪条新摘要覆盖，并保留旧摘要和它的摘要 hash，方便回查。

4. **排序加权 + 归档冷热**（对应 Humanlike_Memory 的分层生命周期）：搜索结果在 BM25 之上做温和加权——越新越靠前（30 天半衰，约 0.85–1.15 倍），同一条原文出现在多个来源时更可靠（每个额外来源 +8%）；每条命中带热（≤7 天）/温（≤30 天）/冷（>30 天）归档状态，`compact_audit status` 统计各归档冷热。冷归档只标「可清理候选」提示，工具只读、原文永不删除。

这四点都只改排序/输出/审计逻辑，不写任何文件。

## 为什么占用小

- 依赖只有包内的 Live Compact；搜索/读回/审计不引入额外 npm 依赖。
- 没有后台定时器、没有数据库、没有索引/缓存文件；工具调用现扫现搜，用完即释放。
- 流式读文件，不把整份归档读进内存；分词直接计数，不生成大 token 数组。
- 读回默认最多 4000 字符（最大 20000），输出上限 12000 字符。
- 只注册 3 个工具，`compact_search` 的批量查询一次扫描算完。

## 安全与边界

- **只读**：工具不 append 会话事件、不写归档、不改配置、不发网络请求。
- 所有 `ref` 都校验路径段，拒绝 `..`、斜杠和未知目标；读文件限定在配置的归档根目录内。
- 只支持本机归档（工具声明 `host: 'independent'`），不跨执行主机。
- 支持当前已知格式：weave、Live Compact 影子层、log-prune `.日志`/`.jsonl`、DSH 会话 `.jsonl[.zstd]`。
- 当前会话事件优先从内存 `session.snapshotEvents()` 取；取不到时回退到 `$DSH_HOME/sessions/**/session*.jsonl.zstd`。

## 开发与测试

```sh
npm test        # 13 个单测
npm run check   # 语法检查
```

## License

MIT（包内 Live Compact 自带其 LICENSE/NOTICE）
