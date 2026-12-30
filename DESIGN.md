# dsh-tool-search — Hermes 风格工具搜索与瘦身插件

> DeepSeek Harness 插件：当模型可见工具目录很大时，把长尾工具折叠为三个桥接工具
> （`tool_search` / `tool_describe` / `tool_call`），核心工具保持直通，语义搜索（rerank）
> 按需发现工具，大幅降低每次模型请求的工具 schema token 占用。

## 1. 背景与目标

DSH 是"一切皆插件"，工具数量随 MCP 服务、社区插件增长。所有工具 schema 全量注入
上下文时，几百上千个工具的描述会吃掉大量 token（Hermes 实测 Cloudflare 单个 MCP
的纯名称就约 32K token）。目标：

1. **渐进式披露**：核心工具永远直通；长尾工具按档折叠，模型需要时再搜索/加载。
2. **搜索发现**：`tool_search` 用配置的 rerank 模型做语义搜索（不做本地 BM25，用户判定效果差）。
3. **用户可定制**：工具分组通过对话式技能完成（模型提案 → 用户确认 → 写配置）；
   rerank 模型由技能引导用户配置；预加载为可选项（需配模型）。
4. **配置两级**：用户级 `~/.dsh/dsh-tool-search.json`（全局）或项目级
   `<workspace>/.dsh/dsh-tool-search.json`（按项目），由用户选择。

## 2. 参考：Hermes Tool Search（NousResearch/hermes-agent）

- 机制：MCP/插件工具替换为 `tool_search(query, limit?)` / `tool_describe(name)` /
  `tool_call(name, arguments)` 三个桥接工具；模型按需加载 schema 并调用。
- 分级披露（tiered disclosure）：
  - Tier 0：无延迟工具 → 全量直通，桥不出现。
  - Tier 1：清单（名称+一句话描述）塞得进预算 → 桥 + 清单。
  - Tier 2：清单超预算、纯名称也超 → 桥 + 每服务器一行摘要。
  - 预算 = `min(threshold_pct% × 上下文窗口, listing_max_tokens)`，每轮重算。
- `tool_call` 解包：守卫/审批/钩子全部对着**真实工具名**跑，主链感知底层工具。

## 3. DSH 接缝（源码核实）

| 需要 | 接缝 | 位置 |
| --- | --- | --- |
| 变换模型可见工具面 | `system-prompt/assemble` 瀑布：`ctx.on('system-prompt/assemble', async (assembly, context, next) => ...)`，可改写 `assembly.tools` 与 `assembly.sections` | `packages/core/system-prompt/src/index.ts:532` |
| 读取全量目录 | `ctx.tools.schemas(scope?)` → `ToolSchema[]`（name/description/parameters） | `packages/core/tools/src/index.ts:1234` |
| 重渲染 PTC SDK 声明 | `renderToolsSdk` / `renderToolsSdkPy`（公共导出，按段文本判语言） | `packages/core/tools/src/ts-types.ts:297`、`packages/core/tools/src/py-types.ts:763`；0.2.1-rc.3 起搬到 `packages/core/tool-executor-ptc/src/ts-types.ts:312` / `py-types.ts:762`，由 `@deepseek-ai/dsh-tool-executor-ptc` 根导出（`dsh-tools` 不再导出）→ 只能运行时惰性解析；0.3.0-rc.1 起该包更名 `@deepseek-ai/dsh-tool-registry-ptc`，插件按新包名优先解析、旧名兜底 |
| 桥接执行真实工具 | `ctx.tools.execute({ callId, name, arguments, agent, signal })` → 走完整管线（pre-policy → guards → dispatch → post-policy → 通知），事件落库 | `packages/core/tools/src/index.ts:1342` |
| 注册桥/管理工具 | `ctx.tools.register(definition)`（output.schema/render 必填） | `packages/core/tools/src/index.ts:1037` |
| 注册技能 | `ctx.skills.register({ name, description, content })` | `packages/skill/skill/src/index.ts:440` |
| 会话工作目录 | `agent.session.cwd`（Session 类型 `cwd?: string`） | `packages/core/session/src/types.ts:73` |
| DSH 用户根 | `$DSH_HOME` 缺省 `~/.dsh`（本地解析，不引依赖） | `packages/util/home-paths` |
| CallId | `CallId(str)` 品牌函数，从 `@deepseek-ai/dsh-llm` 导入 | `packages/llm/llm/src/brand.ts:38` |

⚠️ **不能用 `tools.restrict()` 做瘦身**：它只过滤继承的全局工具且隐藏后 dispatch 直接
`UNKNOWN_TOOL`（"看到却调不动"，PLAN-056 教训）。正确做法是只改 `assembly.tools`
模型表面，注册表保持完整。

## 4. 架构

```
dsh-tool-search = 三部分
├─ ① Hermes 桥引擎（插件本体）
│    tool_search / tool_describe / tool_call + system-prompt/assemble 瀑布分级披露
├─ ② 配置向导技能 tool-slimmer-setup（随包注册）
│    模型对话提案分组 → 用户确认 → 选择全局/项目级 → 引导配置 rerank 模型 → 写配置
└─ ③ 语义匹配器（rerank，仅此一种）
     tool_search 排序 + 可选会话预加载
```

### 4.1 分级披露（每轮 assemble 重算）

```
catalog = ctx.tools.schemas(scope)                       # 全量注册面
core    = config.core ∪ 桥工具 ∪ 管理工具 ∪ 'skill' ∪ warm集  # 永远 eager（warm 按会话动态）
deferred = catalog − core
catalog 大小 ≤ minCatalogSize (12) 或 deferred 为空 → Tier 0：原样返回
budget = min(thresholdPct% × contextWindow, listingMaxTokens)
manifest = 按组输出的 "name - description" 文本
manifest 估 token ≤ budget      → Tier 1：桥 + 分组清单
纯名称清单 ≤ budget             → Tier 2：桥 + 纯名称分组清单
否则                            → Tier 3：桥 + 每组一行摘要（组名 + 工具数）
替换 assembly.tools = eager 工具 + 3 桥；清单以 runtime context 追加进 assembly.contexts
```

幂等：目录来自注册表（`ctx.tools.schemas`），变换不改注册表，每轮重建即幂等。

> ⚠️ **清单必须挂 contexts 而非 sections**：`SystemPrompt.assemble()` 在瀑布后若存在
> complete prompt section（GUI 的 persona 即 complete），会把 `sections` 整个替换掉——
> 挂在 sections 的清单会被丢弃（实测 v0.1.0 线上清单从未出现）。`contexts` 走
> runtime-context 快照，不受 complete 覆盖。
>
> ⚠️ **清单带显式头**：manifest 前置 "Deferred tool catalog — these tools are NOT
> directly callable..."，防止模型把清单误读为全量可见（实测模型曾把注册表目录结果 +
> 清单当作"可见集 = 全量"）。`tool_slimmer_catalog` 结果也逐工具标注 `deferred` 状态。

### 4.2 桥接工具（含动态注入）

- `tool_search(query, limit?)`：目录（name+description+组）送 rerank 排序 → top-K。
  未配置 matcher 或 rerank 失败 → **关键词兜底**（精确名 > 名字子串 > 描述词，零依赖），
  返回 `{matches, mode: 'rerank'|'keyword', hint?}`。**命中工具按排名填空 warm 位（不淘汰已有 warm 工具）**。
- `tool_describe(name)`：返回单个工具的完整 schema（含 parameters），并 **warm 该工具**。
- `tool_call(name, arguments)`：校验名字 ∈ 目录且非桥本身 → `ctx.tools.execute` 以
  真实名执行（`callId = CallId('<外层callId>:tool:<name>')`）→ 返回 `{ok, value|error}`，
  并 **warm 该工具**。审批/守卫/事件全部对着真实工具名，与 Hermes unwrap 语义一致。

 **warm 集 = 动态注入机制**：`tool_search` 只把命中按顺序填入空位（不淘汰、不重排
 已有 warm 工具，已 warm 的名字跳过）；`tool_describe`/`tool_call` 把命中工具加入
 会话的 warm 集，超过 `maxWarmTools`（默认 8）时按 LRU 淘汰最久未用者。预加载（§4.6）
 也走 LRU。warm 集按 sessionId 隔离，下一轮起其完整 schema 直接出现在模型可见工具
 列表里（不再需要桥）。搜索只填空位的原因：一次搜索返回整页命中，若按 LRU 入集会瞬间
 把刚查看/调用过、正在使用的工具挤掉；真实使用续期可后续经宿主执行钩子补上，本修复
 不依赖它即可先解决抢占。这就是"工具动态注入上下文"：模型搜到一个工具 → 它进入上下文
 → 后续轮原生调用。

### 4.3 配置

**cordis.yml（静态开关，改需重启）**：

```yaml
plugins:
  tool-search:
    enabled: auto            # auto/on/off（auto = 目录 > minCatalogSize 才桥接）
    thresholdPct: 5
    listingMaxTokens: 4000
    contextWindow: 128000
    searchDefaultLimit: 5
    maxSearchLimit: 20
    minCatalogSize: 12
    configScope: auto        # user | project | auto（auto = 项目文件存在则用项目）
    core: [todo_write]       # 额外永远直通的工具
    matcherTimeoutMs: 15000
    maxWarmTools: 8          # warm 集上限（search 只填空位；describe/call/preload 满时 LRU 淘汰）
```

**运行时文件 `dsh-tool-search.json`（技能写、用户可手改、mtime 热重载）**：

- 用户级：`~/.dsh/dsh-tool-search.json`
- 项目级：`<workspace>/.dsh/dsh-tool-search.json`
- `configScope: project` 且项目文件缺失 → 警告并回落用户级。
- 合并：运行时文件覆盖 cordis.yml 的同名键；`core` 取并集。

```json
{
  "version": 1,
  "groups": [
    { "name": "git", "tools": ["git_status", "git_diff"], "prefixes": [] },
    { "name": "mcp-github", "tools": [], "prefixes": ["mcp_github_"] }
  ],
  "matcher": { "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1/rerank", "apiKey": "sk-...", "model": "qwen3-reranker", "topN": 20 },
  "preload": { "enabled": false, "topK": 5 },
  "core": ["read_file", "write_file"]
}
```

### 4.4 管理工具（永远 eager）

- `tool_slimmer_catalog()`：返回全量目录（按现有分组），供技能做分组提案。
- `tool_slimmer_update_config(groups?, matcher?, preload?, scope?)`：校验并写运行时
  配置文件，返回写入路径与摘要。scope ∈ user|project。

### 4.5 技能 tool-slimmer-setup（随包注册）

工作流：`tool_slimmer_catalog` 读目录 → 对话提案分组 → 用户确认/修改 → 询问
全局/项目级 → **必导 matcher 配置**（说明 rerank 端点如 qwen3-rerank、endpoint/
apiKey/model；用户暂不提供则用关键词兜底并说明差异）→ 可选预加载 → 写入配置。

### 4.6 预加载（可选）

`preload.enabled && matcher` 配置时：会话首次 assemble 用会话最近用户消息对目录
rerank，topK 命中并入该会话的 warm 集（LRU 上限 maxWarmTools）。matcher 未配置而
preload 开启 → 记警告并保持不激活（不 fail-loud，因配置可由技能稍后写入）。

## 5. 防坑清单

| 坑 | 对策 |
| --- | --- |
| 看到却调不动 | 只改模型表面（assemble 瀑布），不用 restrict |
| 桥被自己延迟 | 桥+管理工具+skill 强制 eager |
| 目录中途变化 | 每轮从注册表重建；`tools/change` 触发缓存失效 |
| 审批显示 tool_call 而非真实工具 | 桥 body 用真实名 execute，审批层天然看真名 |
| 模型伪造工具名 | tool_call 校验 ∈ 目录且非桥 |
| complete prompt 覆盖 sections | **清单挂 contexts**（实测修复：v0.1.0 清单从未渲染） |
| 无 matcher 时搜索死路 | 关键词兜底（精确名>名字子串>描述），永不报错 |
| 隐藏的工具永远找不到 | warm 机制：搜/查/调过的工具自动注入可见集 |
| 一次搜索把刚用过的工具挤掉 | `tool_search` 只填空 warm 位、不淘汰；describe/call/preload 才按 LRU 淘汰 |
| 同会话连续 `tools/change` / 装配重入时限制被清掉、目录缩水成当前可见集（issue #15：工具数 44→315 持续 13 步、manifest 反转） | 同一 Agent 的 remount/assemble/syncWarm 走串行 lane；`refreshAgents` single-flight + 合并队列；目录快照 = 已知行 ∪ scoped 视图 ∪ 未加限制清单；安装限制不再先 clear；延迟 `tool_call` 用 `exposed` 计数暂停重装、结束按脏标记重算；`installRestriction` 统一守卫 disposed/live/exposed |
| 重启/恢复会话后首轮暴露完整目录（issue #12：203–210 个工具、未折叠） | `agent/created` 挂载返回 Promise 等宿主 await；`assembleNow` 发现目录快照与可见工具不一致或客户端未挂载时在装配内 remount；`absorbLateTools` 在 `tools/change` 与装配/延迟披露收尾同步并入晚注册工具，延迟期间只更新期望限制不改实际限制；`catalogSnapshot` 计入 `desiredDeny` |
| 配置改了不生效 | mtime 热重载 + 写入时主动失效 |
| dsh 0.2.1-rc.3 上插件整体不加载 / 表改写失效 | 渲染器惰性解析（`dsh-tool-executor-ptc` → `dsh-tools` → `{}`）；`assembly.tools` 不存在时只改 `tools:sdk` 与 contexts，绝不读/写表 |
| dsh 0.2.2-alpha.2 / 0.2.2-rc.1 / 0.2.2-rc.3 / 0.2.2-rc.5 上原生工具声明不再经过本插件 | 原生 schema 由宿主的 `ToolExecutor.describe()` 产出，瀑布只交出 `sections`/`contexts`/`variables`；插件把 `context.toolSet` 传进 `schemas()`/`get()` 保证不披露未准入工具，并只重写 `tools:sdk` 与目录 |
| dsh 0.3.0-rc.1 上「按步骤定工具」被删 | 工具由 provider 按 Agent 添加、`ctx.tools` 只路由，瀑布无工具表。插件改用 `agent.ctx.tools.restrict()` 把目录里的工具从该 Agent 的继承集里排除（只 deny 全局注册表里也有的名字，误伤不到别人加在该 scope 的工具），`tool_call` 期间解除限制再 execute，并忽略由自身限制引发的 `tools/change`；工具表瘦身只对仍自带表的宿主生效 |
| PTC 作用域被当成 native 改写（顶掉 run_code） | 保留折叠后的工具表，改渲染 `tools:sdk`：只声明 eager+桥，语言由段文本判定（`interface ToolArgsMap`/`TypedDict`），认不出就不动；目录随 `run_code` 版表头注入 contexts；`both` 把 run_code 并入 eager，桥拒调 |

## 6. 里程碑

- v0.1.0：桥引擎 + 分级披露 + rerank 搜索 + 管理工具 + 技能 + 两级配置 + 预加载
- v0.1.9：适配 dsh 0.2.1-rc.3 → 0.2.1-rc.4 / 0.2.2-alpha.2（渲染器按包惰性解析、宿主拥有原生工具表时降级为只改声明与目录、瀑布接入 `ResolvedToolSet` 步骤准入）
- v0.1.10：适配 dsh 0.2.2-rc.1（清单升级：`@deepseek-ai/dsh-*` 0.2.2-rc.1、cordis ~4.1.0、schemastery ~3.19.0；rc.1 相对 0.2.2-alpha.2 未改动本插件依赖的任何接缝，无代码变更）
- v0.1.11：适配 dsh 0.2.2-rc.3（清单升级：`@deepseek-ai/dsh-*` 0.2.2-rc.3；rc.3 的 tools 改动均为新增契约——审批/守卫/后置拦截可携带结构化 `info`、`ToolContextUnavailableError`、只读工具并发安全声明——本插件只读 `error.message`，不受影响。锁文件需重建：rc.1 树里精确 peer 的传递依赖（如 `dsh-sandbox-policy@0.2.2-rc.1`）会与 rc.3 冲突，删 `package-lock.json` + `node_modules` 后 `npm install` 即可，不要用 `--legacy-peer-deps`）
- v0.1.12：适配 dsh 0.2.2-rc.5（清单升级：`@deepseek-ai/dsh-*` 0.2.2-rc.5；rc.3 → rc.5 仅 13 个 commit，与本插件接缝相关的唯一源码改动是 `packages/llm/llm/src/error.ts` 新增 `CONTENT_REFUSED` 失败码，而本插件不消费 LLM 失败码；tools / session / system-prompt / PTC 源码零改动。同样需删锁文件与 `node_modules` 后重装）
- v0.1.13：适配 dsh 0.3.0-rc.1（清单：`@deepseek-ai/dsh-*` 0.3.0-rc.1、cordis ~4.2.0、schemastery ~3.20.0，peer 保留旧范围并追加 `^0.3.0-rc.1`/`~4.2.0`/`~3.20.0`；**新增 `engines.dsh`**：0.3.0 给 PTC 包改名后旧名 peer 不存在 0.3 线，而安装期闸门（`app-boot/src/plugin-compatibility.ts`）优先读 `engines.dsh`、缺失时才逐个判定 peer（含 optional），故由 `engines.dsh` 声明支持的宿主版本线，`tests/compatibility.spec.ts` 钉住该决定。代码：工具挂载从「步骤工具条件」改为 `agent.ctx.tools.restrict()` 的 Agent 级限制（`tool-registry-roots`），`tool_call` 期间解除限制再 `ctx.tools.execute`（`tool-call-parent` 的 parent 只对 pipeline 有意义，batch 入口不受影响）；`ctx.tools.execute` 只剩批量形态，删掉双重断言；`ToolCallParent` 字段是 `host` 而非 `environment`；`knowledgeTool` 改读挂载快照（限制会收窄 scoped 读）；PTC 渲染器包名改 `@deepseek-ai/dsh-tool-registry-ptc`。测试宿主改用真实 `NativeToolRegistry`/`ToolRuntime`/`SystemPrompt` + `PersistedSessionDataService`/`SessionProjectionRegistry`，并给插件函数补 `inject`，否则 cordis 4.2 下 `ctx.tools` 为 undefined）
- v0.1.14：适配 dsh 0.3.0-rc.2（清单：`@deepseek-ai/dsh-*` 0.3.0-rc.2、cordis ~4.2.0、schemastery ~3.20.0，peer 保留旧范围并追加 `^0.3.0-rc.2`，`engines.dsh` 同步追加；rc.1 → rc.2 共 68 个 commit，与插件接缝相关的非注释源码改动只有 `agent-loop` 把 rc.1 的 `agents` 硬失败放宽为忽略+告警，以及 cua 迁移、plugin-manager 插槽与官方 bundle 调整等无关改动，tools / session / system-prompt / PTC / permission-presets 源码零语义改动；新增 upgrade guide 只有 `cua-native-cleanup`。同样需删锁文件与 `node_modules` 后重装）
- v0.1.15–v0.1.17：严格 PTC 支持（PR #14：从 `tools:sdk` 段读取被折叠作用域的目录；解析带引号的成员名并在每轮装配时合并晚注册绑定；经 `ctx.effect` 在插件卸载时解除已安装的限制）
- v0.1.18：适配 dsh 0.3.0-rc.3（清单：`@deepseek-ai/dsh-*` 0.3.0-rc.3、cordis ~4.2.0、schemastery ~3.20.0，peer 保留旧范围并追加 `^0.3.0-rc.3`，`engines.dsh` 与 optional peer `@deepseek-ai/dsh-tool-registry-ptc` 同步追加；rc.2 → rc.3 与插件接缝相关的非注释源码改动只有 `tool-registry-native` 新增可选 `allow` 过滤（默认行为不变），其余为 cua/app-cast、preset `chat.patch.yml`、user-questions 超时、ui-approval/ui-user-questions、liveshare 与 extensions 目录等无关改动，tools / session / system-prompt / PTC / skill 源码零语义改动；新增 upgrade guide 为 `chat-tools`、`computer-use-skill`、`cua-default-enabled`；宿主 cordis 4.2.1 / schemastery 3.20.1 仍在 peer 的 `~4.2.0` / `~3.20.0` 范围内。代码：严格 PTC 首轮回归修复——PTC 根返回的 `run_code` 传输入口不再进入目录快照、SDK 合并或 `tools.restrict()`（后者拒绝保留的 PTC 程序入口），新增真实根的 first-turn 回归测试；同样需删锁文件与 `node_modules` 后重装）
- v0.1.19：适配 dsh 0.3.0-rc.4（清单：`@deepseek-ai/dsh-*` 0.3.0-rc.4、cordis ~4.2.0、schemastery ~3.20.0，peer 保留旧范围并追加 `^0.3.0-rc.4`，`engines.dsh` 与 optional peer `@deepseek-ai/dsh-tool-registry-ptc` 同步追加；rc.3 → rc.4 仅 2 个提交：release 版本号与 `fix(bash)` 的运行时描述回移，非清单源码改动仅 `packages/shell/tool-bash/src/index.ts` 与 `packages/client/ui-tool/src/client/tool/models/terminal-card-model.ts`，无新增 upgrade guide，与本插件接缝无关；宿主 cordis 4.2.1 / schemastery 3.20.1 仍在 peer 的 `~4.2.0` / `~3.20.0` 范围内；同样需删锁文件与 `node_modules` 后重装）
- v0.1.20：搜索只填空 warm 位（`warmTools` 新增 `fill` 模式），不淘汰已有 warm 工具；`tool_describe`/`tool_call`/preload 仍走 LRU。对应 issue #12 反馈（整页命中入集把刚用过的工具挤掉）；并修复 issue #15：同一 Agent 的 `tools/change`/装配/warm 更新串行化，刷新目录快照改为合并 scoped 视图、已知行与未加限制清单（限制保持安装、不再先清空），延迟 `tool_call` 的解除按嵌套深度计数并在目录变化后重装限制
- v0.1.21：适配 dsh 0.4.0-alpha.1。`tools:sdk` 的 TypeScript 渲染从 `interface ToolArgsMap` 改为 Markdown `Available` 工具区块加签名围栏；插件新增 Markdown 区块的识别、解析与过滤，保留旧接口格式；重渲染时按段文本保留 `function-body` 或非 `function-body` 指令。清单追加 0.4 范围，devDeps 与测试宿主升到 0.4.0-alpha.1
- v0.1.22：适配 dsh 0.4.0-rc.1（清单：devDeps 所有 `@deepseek-ai/dsh-*` 升到 0.4.0-rc.1，cordis ~4.3.0、schemastery ~3.21.0；peer 与 engines.dsh 追加 `^0.4.0-rc.1` / `~4.3.0` / `~3.21.0`，optional peer `@deepseek-ai/dsh-tool-executor-ptc` 保留旧范围；rc.1 的 `renderToolsSdk` 签名仍为 `(schemas, programFormat)`，`tools:sdk` 仍为 Markdown `Available` 区块加签名围栏，与 alpha.1 一致，插件无需再改渲染逻辑；rc.1 相对 alpha.1 的接缝变化仅 `declare module` 改为指向 `@deepseek-ai/dsh-llm/types`、PTC 移除 Python 渲染导出，插件不受影响；同样删锁文件与 `node_modules` 后重装）
- v0.1.23：合入上游 PR #9（可选 `matcher.instruction`，origin/main 的 `1336f1a`）与 PR #3 的安全修复（origin `1660804`/`a15af46`/`2a7e8e8` 的移植子集）：`tool_call` 保留底层结果的内容/展示元数据/延迟上下文/结束轮次，并把失败以真实失败结果返回（`tools/execute` 观察器按 `exec.token` 配对）；rerank 拒绝畸形根与非法 index/score；目录按名去重；`Intl.Segmenter` 中文分词与中英同义词；`withManifest` 去重；`catalogSnapshot` 仅对自身限制隐藏的 known 行回退全局清单
- v0.1.24：修复 issue #12（重启/恢复会话首轮暴露完整目录）：`agent/created` 监听返回挂载 Promise 阻塞首轮装配；`assembleNow` 检测目录快照与当前可见工具不一致（含未挂载 Agent）时在装配内 remount；`tools/change` 同步调用 `absorbLateTools` 吸收晚注册全局工具，按 Agent 增删则在下一次装配/收尾吸收；延迟披露期间只更新期望限制、不安装限制，执行结束后统一 `applyDesired`；`catalogSnapshot` 将 `desiredDeny` 纳入自身 deny 判定；新增 6 个首轮回归测试
- v0.1.25：适配 dsh 0.4.0-rc.2（清单：devDeps 所有 `@deepseek-ai/dsh-*` 升到 0.4.0-rc.2，cordis ~4.3.0、schemastery ~3.21.0 保持不变；peer 与 `engines.dsh` 追加 `^0.4.0-rc.2`；rc.2 相对 rc.1 的非注释源码改动仅客户端 UI 与 `packages/util/file-operations/src/index.ts`（POSIX 新建文本文件默认 0644 受 umask 约束、`writeBytes` 0600、替换保留权限、move 保留源权限位），唯一新增 upgrade guide 为 `v0.4.0-rc.2/new-text-file-permissions`；tools/agent/session/system-prompt/PTC/skill 源码未变，插件无需改源码；同样删锁文件与 `node_modules` 后重装）
- v0.2.0：`tools/change` 目录缓存、更多 rerank 端点兼容、web UI 状态显示
