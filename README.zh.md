# dsh-tool-search

[![release](https://img.shields.io/npm/v/dsh-tool-search?style=flat&label=release&color=blue)](https://www.npmjs.com/package/dsh-tool-search)
[![downloads](https://img.shields.io/npm/dt/dsh-tool-search?style=flat&label=downloads&color=blue)](https://www.npmjs.com/package/dsh-tool-search)
[![stars](https://img.shields.io/github/stars/Letter2025/dsh-tool-search?style=flat&label=stars&color=blue)](https://github.com/Letter2025/dsh-tool-search)
[![license](https://img.shields.io/github/license/Letter2025/dsh-tool-search?style=flat&label=license&color=blue)](LICENSE)
[![docs](https://img.shields.io/badge/docs-English%20%7C%20%E4%B8%AD%E6%96%87-0075cc?style=flat&labelColor=555555)](https://github.com/Letter2025/dsh-tool-search/blob/main/README.md)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的工具搜索与瘦身插件：Hermes 风格渐进式披露。当工具目录变大（挂了多个 MCP 服务或插件工具）时，每个工具的 JSON schema 都会在每一轮注入模型上下文——大量 token 花在本次任务根本用不到的工具上。本插件把长尾工具折叠到三个桥接工具后面，让模型通过配置的 **rerank 模型**按需搜索、加载和调用。

- **核心工具永远直通**——文件/终端/必备工具始终直接可见。
- **桥接工具**——`tool_search` / `tool_describe` / `tool_call` 替代被折叠的 schema。
- **分级披露**——目录越大，模型可见清单自动越精简。
- **对话式配置**——随包技能 `tool-slimmer-setup` 通过对话帮你分组，并引导配置 rerank 模型。
- **全局或按项目**——分组/匹配器存在 `~/.dsh/dsh-tool-search.json`（全局）或 `<workspace>/.dsh/dsh-tool-search.json`（按项目），由你选择。

## 安装

```sh
dsh plugin --profile web add dsh-tool-search
```

## 工作原理

灵感来自 [Hermes Agent 的 Tool Search](https://hermes-agent.nousresearch.com/docs/zh-Hans/user-guide/features/tool-search)。每一轮，插件的 `system-prompt/assemble` 监听器计算档位并替换模型可见工具：

| 档位 | 条件 | 模型看到 |
| --- | --- | --- |
| 0 | 目录很小 / 无可折叠工具 | 全量直通，桥不出现 |
| 1 | 分组清单塞得进预算 | 桥 + `## 组` 名称/描述清单 |
| 2 | 只有纯名称塞得进 | 桥 + 纯名称清单 |
| 3 | 纯名称也超预算 | 桥 + 每组一行摘要（组名: 数量） |

预算 = `min(thresholdPct% × 上下文窗口, listingMaxTokens)`，每轮重算。清单挂在 runtime context 上，不会被 complete prompt 组合丢弃。

**动态注入**：搜索只把命中填入会话可见集的空闲 warm 位；查看或调用某个延迟工具会把它加入 warm 集（超过 `maxWarmTools` 时 LRU 淘汰）。warm 工具的完整 schema 注入后续轮次的上下文——模型按需把工具拉进上下文，而不是永远堆着全部工具。

`tool_call` 执行时，插件以**真实工具名**走 `ctx.tools.execute`——审批、守卫、会话事件全部对着底层工具，永远不是桥本身。桥结果会镜像底层工具渲染出的内容与展示元数据，转交它的延迟上下文与结束轮次信号，并把底层工具的失败作为桥自身的失败抛出。`tool_search` 用配置的 rerank 模型排序；未配置 matcher 或 rerank 失败时降级为**关键词匹配**（精确名 > 名字词 > 分组名 > 描述词，带中文分词与少量中英同义词），永不报错。

## 对话式配置

对你的 agent 说：

> 帮我配置 dsh-tool-search 的工具分组

`tool-slimmer-setup` 技能会读取目录、提出分组方案、与你确认、询问配置**全局还是按项目**，并引导你配置 rerank 匹配器（`tool_search` 和预加载的前置条件）。

## 配置

静态调优放在 profile 的 `cordis.patch.yml`（改后需重启）：

```yaml
- id: tool-search
  config:
    enabled: auto        # auto | on | off
    thresholdPct: 5      # 清单预算占上下文窗口的百分比
    listingMaxTokens: 4000
    configScope: auto    # user | project | auto（存在项目文件时优先）
    core: [todo_write]   # 额外永远直通的工具
    maxWarmTools: 8      # 动态注入工具上限（搜索只填空位；查看/调用满时 LRU 淘汰）
```

工具分组、匹配器和预加载放在运行时文件（用户级为 `~/.dsh/dsh-tool-search.json`）：

```json
{
  "version": 1,
  "scope": "user",
  "groups": [
    { "name": "git", "tools": ["git_status", "git_diff"] },
    { "name": "mcp-github", "prefixes": ["mcp_github_"] }
  ],
  "matcher": {
    "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1/rerank",
    "apiKey": "sk-...",
    "model": "qwen3-reranker",
    "instruction": "Given a user's request, retrieve the tool that can directly perform it. Match the requested action verb exactly.",
    "topN": 20
  },
  "preload": { "enabled": false, "topK": 5 },
  "core": ["read_file", "write_file"]
}
```

- `groups`：精确工具名和/或名称前缀；工具归入第一个命中的组。
- `matcher`：OpenAI 兼容的 `/v1/rerank` 端点——唯一的匹配器类型。可选 `instruction` 会原样发送给 rerank 模型，用来约束“按用户动作选工具”的语义；未配置 matcher 时 `tool_search` 返回引导提示。
- `preload`：可选；启用（需配 matcher）后，会话首轮会用任务描述语义预加载 top-K 命中工具进 eager 集。
- 文件按 mtime 热重载，下一轮生效。

## 桥接工具

| 工具 | 作用 |
| --- | --- |
| `tool_search(query, limit?)` | 搜索延迟目录（rerank，关键词兜底），返回排序后的 `{name, description, group}` 匹配；命中工具填入可见上下文的空 warm 位，不淘汰已有 warm 工具 |
| `tool_describe(name)` | 加载单个延迟工具的完整 schema；该工具注入可见上下文 |
| `tool_call(name, arguments)` | 以真实工具名调用延迟工具；审批/守卫/事件都走真实工具；结果保留底层工具的内容、元数据、延迟上下文与结束轮次信号；该工具注入可见上下文 |

## 设计要点与坑

- 瘦身只改写**模型可见表面**（`system-prompt/assemble`），注册表保持完整，延迟工具仍可执行。
- 桥、两个配置工具和 `skill` 永远 eager，不会被自己延迟。
- **PTC（`run_code`）作用域保留传输工具，不保留声明。** 这类作用域的线上工具表已被 `dsh-tools` 折叠成只剩 `run_code`，所有声明挪进 `tools:sdk` 提示词段——那正是要瘦身的 token 所在。插件因此不改工具表（改写会把 `run_code` 从提示词里抹掉），而是重渲染该段：只声明 eager 核心加桥工具，并把延迟目录以 `run_code` 版表头注入运行时上下文。段所用的生成器从段文本自身判定（`interface ToolArgsMap` = TypeScript，`TypedDict` = Python）；无法识别的文本整段放行，绝不用错语言重写。`both` 模式下 `run_code` 保持 eager（桥也拒绝按名调用它）并同样重写声明；native 会话不受影响。
- **dsh 0.2.1-rc.3 挪动了两个接缝。** PTC 渲染器搬到 `@deepseek-ai/dsh-tool-executor-ptc`，`@deepseek-ai/dsh-tools` 不再导出它们，因此改为运行时动态导入：新包优先、`dsh-tools` 兜底；两个都不在的宿主按"关闭声明重写"加载，而不是让整个依赖图导入失败。该版本还只把 `sections`/`contexts`/`variables` 交给瀑布、工具表由宿主在之后追加，所以没有自带工具表的装配会原样返回：这类宿主上本插件提供声明重写与目录注入，工具表瘦身只对更早版本生效。 到 0.2.1-rc.4 / 0.2.2-alpha.2 / 0.2.2-rc.1 / 0.2.2-rc.3 / 0.2.2-rc.5 这条分工彻底化：原生 schema 归宿主的工具执行器所有，步骤的 `ResolvedToolSet`（`context.toolSet`）会传进每一处目录与声明查询，未准入该步骤的工具不会被披露。0.2.2-rc.1、0.2.2-rc.3 与 0.2.2-rc.5 都没有改动这些接缝——rc.3 对 tools 的改动（审批与守卫的结构化 error 身份、`ToolContextUnavailableError`、并发安全声明）与 rc.5 新增的 `CONTENT_REFUSED` LLM 失败码都是新增能力——因此 v0.1.10、v0.1.11 与 v0.1.12 都只是清单升级。
- 关键词匹配只作为**兜底**：rerank 是首选排序，未配置 matcher 或 rerank 失败时降级（精确名 > 名字词 > 分组名 > 描述词），搜索永不报错。查询分词用 `Intl.Segmenter` 的词边界（`git_status` 保持一个词，中文按词切分），并附加少量中英同义词组。
- **搜索只填空位，不淘汰已有工具。** `tool_search` 一次返回整页命中，若也按 LRU 入集，会把模型刚查看或调用过的工具挤掉。因此搜索只按排名填空闲 warm 位，不动已有 warm 条目；`tool_describe`、`tool_call` 与预加载仍按 `maxWarmTools` 走 LRU。
- **dsh 0.3.0-rc.1 把「按步骤定工具」换成了「按 Agent 定工具」，所以插件改为把目录挂到 Agent 上，而不是改工具表。** provider 为每个 Agent 添加 tools，`ctx.tools` 只负责路由；tool executor 变成根注册表，于是瀑布依旧拿不到工具表（只有 `sections`/`contexts`/`variables`），表由宿主自己在其后追加。插件因此用 `agent.ctx.tools.restrict()` 限制该 Agent，且只过滤它**继承**来的工具、绝不动自己注册的那些，并在 `tool_call` 期间解除该限制，使嵌套执行重新进入注册表时被搜索到的工具已经可用。该限制同样会触发 `tools/change`，所以插件自己引发的那次刷新会被丢弃，不会自我级联。`ctx.tools.execute` 现在只有批量形态（`calls`/`signal`/`agent`，没有单调用形态，也不需要双重断言），`ToolCallParent` 携带的是 `host` 目标而不是序列化的调用，PTC 渲染器迁到 `@deepseek-ai/dsh-tool-registry-ptc`（原 `-tool-executor-ptc`）。因此工具表瘦身只对「装配里仍自带工具表」的宿主生效；不带表的装配只得到声明重写与目录注入。dsh 0.3.0-rc.2 没有改动这些接缝——`packages/` 里仅有的非注释源码改动是 cua bundle 迁移、plugin-manager 与 `official-bundles` 的新增，以及 `agent-loop` 把 rc.1 对 `agents` 配置的直接拒绝改为忽略并告警——因此 v0.1.14 也只是清单升级。针对同一 Agent 的并发 `tools/change` 通知、装配与 warm 集更新现在经该 Agent 的串行队列依次执行；每次刷新读取目录时会把该 Agent 的 scoped 视图与已缓存行、未加限制的注册表清单合并，因此在前一次限制仍安装时到达的 remount 不会再把自己收窄后的可见集当成完整目录而把限制清掉。延迟 `tool_call` 只在本次执行期间（按嵌套深度计数）解除限制，执行结束后若目录在此期间有变化，则按新目录重新计算并恢复限制。
- **严格 PTC 作用域里的 `run_code` 是传输入口，不是延迟绑定。** PTC 根注册表对 `ctx.tools.getAll(agent)` 只返回它的程序入口（`run_code`），而 `tools.restrict()` 拒绝保留的 PTC 程序入口。插件因此在合并 SDK 声明之前就把该入口从目录快照里剔除，且限制里绝不点名它，新建的严格 PTC Agent 首轮即可正常装配，不再报 `tools.restrict() cannot name reserved PTC program entry "run_code"`。dsh 0.3.0-rc.3 没有改动这些接缝——`packages/` 里仅有的非注释源码改动是 computer-use/app-cast、preset 的 `chat.patch.yml`、`tool-registry-native` 的可选 `allow` 过滤、ui-approval 的拒绝倒计时、user-questions 超时链路、liveshare 端点分类与 extensions 目录——因此 v0.1.18 只是清单升级加这次回归修复。dsh 0.3.0-rc.4 同样没有改动这些接缝——rc.3 → rc.4 之间只有发版版本号提升与一次 `fix(bash)` 回移（tool-bash 运行时描述、terminal-card-model），无新增升级指南——因此 v0.1.19 也只是清单升级。
- **dsh 0.4.0-alpha.1 把 PTC 的 SDK 段改成了 Markdown。** 工具声明变成 Markdown `Available` 工具区块加签名代码围栏，不再是 `ToolArgsMap` 接口。插件同时识别、解析和过滤旧接口与 Markdown 区块；v0.1.21 声明 0.4 版本线，并保留 0.3 的格式可用。
- **dsh 0.4.0-rc.1 沿用了 alpha.1 的 Markdown SDK 段与 `renderToolsSdk(schemas, programFormat)` 签名。** rc.1 相对 alpha.1 的接缝变化只有上游 `declare module` 改指 `@deepseek-ai/dsh-llm/types`（插件没有此类声明）以及宿主不再导出 Python SDK 渲染器（插件保留旧分支），因此 v0.1.22 只是清单升级：devDeps 升到 0.4.0-rc.1、cordis ~4.3.0、schemastery ~3.21.0，peer 与 engines.dsh 追加 `^0.4.0-rc.1` / `~4.3.0` / `~3.21.0`，optional 的 `@deepseek-ai/dsh-tool-executor-ptc` 保留旧范围（0.3.0 起已改名，没有 0.4 线可指）；同样删锁文件与 `node_modules` 后重装。
- **v0.1.23 把上游 PR #9 与 PR #3 的安全部分并回 main。** `matcher.instruction` 现为可选配置字段并原样发给 `/v1/rerank`（PR #9）。结果保真与健壮性取自 PR #3：`tool_call` 镜像底层渲染内容、展示元数据、延迟上下文、结束轮次信号与结构化失败（经 `tools/execute` 按 `exec.token` 配对，因为失败的嵌套调用是以 `ToolBatchResult` 返回给桥，而不是抛出）；rerank 返回畸形载荷时直接抛错而不是半截采用，丢弃非整数 index 与非有限 score，目录重名保留首项，关键词搜索支持中文分词与同义词；`withManifest` 替换旧 manifest 上下文而不是追加第二份；目录快照只对「插件自身限制隐藏的行」回退到未限制清单，因此被上游隐藏的工具不会在 remount 刷新时复活。
- **v0.1.24 修复重启或恢复会话后首轮暴露完整目录的问题（issue #12）。** `agent/created` 挂载现返回 Promise，宿主串行事件通道会等到该 Agent 的限制装好再进入首轮装配；错过挂载的 Agent 会在快照与其当前工具不一致时于装配内补挂；`tools/change` 会把晚注册的工具同步并入已挂载目录，并在延迟披露期间重新限制直至本次执行结束。`tests/remount-race.spec.ts` 新增 6 个回归，覆盖等待挂载、错过挂载、无 `tools/change` 的按 Agent 工具增删，以及全局变更与延迟执行期间的晚注册。
- **dsh 0.4.0-rc.2 没有改动本插件消费的接缝。** rc.2 相对 rc.1 的非注释源码改动仅限客户端 UI 与 `packages/util/file-operations/src/index.ts`（POSIX 新建文本文件默认 0644 并受 umask 约束、`writeBytes` 0600、替换保留文件权限、move 保留源权限位）；唯一新增升级指南为 `v0.4.0-rc.2/new-text-file-permissions`，tools、agent、session、system-prompt、PTC 与 skill 源码均未改动。宿主 cordis 4.3.0 / schemastery 3.21.0 与 rc.1 相同，因此 v0.1.25 只是清单升级：版本号、`engines.dsh` 与 peer 范围追加 `^0.4.0-rc.2`，devDeps 升到 0.4.0-rc.2，锁文件与 `node_modules` 重建。
- **清单改用 `engines.dsh` 声明兼容范围，而不是让 peer 范围代表兼容性。** 0.3.0 给 PTC 包改了名，旧名 `@deepseek-ai/dsh-tool-executor-ptc` 没有 0.3 线可指——对它写任何 0.3 范围都是假的——而安装期闸门优先读 `engines.dsh`，只有该字段缺失时才回落到所有 peer（含 optional）。把支持的宿主版本线只在一个地方写清，就不会因为一个已被替换的包名而被拒绝安装。
- 完整架构见 [DESIGN.md](DESIGN.md)。

## 链接

- [GitHub](https://github.com/Letter2025/dsh-tool-search)
- [npm](https://www.npmjs.com/package/dsh-tool-search)
- [设计文档](DESIGN.md)

## 许可证

MIT
