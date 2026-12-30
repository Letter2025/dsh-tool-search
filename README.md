# dsh-tool-search

[![release](https://img.shields.io/npm/v/dsh-tool-search?style=flat&label=release&color=blue)](https://www.npmjs.com/package/dsh-tool-search)
[![downloads](https://img.shields.io/npm/dt/dsh-tool-search?style=flat&label=downloads&color=blue)](https://www.npmjs.com/package/dsh-tool-search)
[![stars](https://img.shields.io/github/stars/Letter2025/dsh-tool-search?style=flat&label=stars&color=blue)](https://github.com/Letter2025/dsh-tool-search)
[![license](https://img.shields.io/github/license/Letter2025/dsh-tool-search?style=flat&label=license&color=blue)](LICENSE)
[![docs](https://img.shields.io/badge/docs-English%20%7C%20%E4%B8%AD%E6%96%87-0075cc?style=flat&labelColor=555555)](https://github.com/Letter2025/dsh-tool-search/blob/main/README.zh.md)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

Tool search & slimming for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): Hermes-style progressive disclosure. When your tool catalog gets large (many MCP servers or plugin tools), every tool's JSON schema is injected into the model context on every turn — wasting tokens on tools the task never uses. This plugin collapses the long tail behind three bridge tools and lets the model discover and load them on demand through a configured **rerank model**.

- **Core tools stay eager** — file/shell/essential tools are always directly visible.
- **Bridge tools** — `tool_search`, `tool_describe`, `tool_call` replace the deferred schemas.
- **Tiered disclosure** — the visible listing shrinks automatically as the catalog grows.
- **Conversational setup** — the bundled `tool-slimmer-setup` skill groups your tools by talking to you, and guides configuring the rerank model.
- **User or project config** — groups/matcher live in `~/.dsh/dsh-tool-search.json` (global) or `<workspace>/.dsh/dsh-tool-search.json` (per project), your choice.

## Install

```sh
dsh plugin --profile web add dsh-tool-search
```

## How it works

Inspired by [Hermes Agent's Tool Search](https://hermes-agent.nousresearch.com/docs/user-guide/features/tool-search). On every turn, the plugin's `system-prompt/assemble` listener computes the tier and replaces the model-visible tools:

| Tier | Condition | Model sees |
| --- | --- | --- |
| 0 | Small catalog / nothing deferrable | Every tool, bridge absent |
| 1 | Grouped manifest fits the budget | Bridge + `## group` name/description listing |
| 2 | Only names fit | Bridge + names-only listing |
| 3 | Even names overflow | Bridge + one line per group (name: count) |

Budget = `min(thresholdPct% × contextWindow, listingMaxTokens)`, recomputed every turn. The manifest rides a runtime context, so it survives complete-prompt composition.

**Dynamic injection**: searching fills only free warm slots in the session's visible set; describing or calling a deferred tool warms it with LRU eviction beyond `maxWarmTools`. A warm tool's full schema is injected into the context for later turns — the model pulls tools into context on demand instead of keeping everything.

When `tool_call` runs, the plugin executes the **real tool by name** through `ctx.tools.execute`, so approvals, guards, and session events all reference the underlying tool — never the bridge. The bridge result mirrors the nested tool's rendered content and presentation metadata, forwards its deferred contexts and turn-conclusion signal, and surfaces a nested failure as the bridge's own failure. `tool_search` ranks with the configured rerank matcher and falls back to keyword matching (exact name > name tokens > group name > description tokens, with Chinese word segmentation and a few bilingual synonyms) when no matcher is configured or the rerank call fails.

## Setup (conversational)

Ask your agent:

> 帮我配置 dsh-tool-search 的工具分组

The `tool-slimmer-setup` skill will read the catalog, propose groups, confirm with you, ask whether the config should be **global or per-project**, and guide you through configuring the rerank matcher (required for `tool_search` and preload).

## Configuration

Static tuning lives in your profile `cordis.patch.yml` (restart to change):

```yaml
- id: tool-search
  config:
    enabled: auto        # auto | on | off
    thresholdPct: 5      # listing budget as % of context window
    listingMaxTokens: 4000
    configScope: auto    # user | project | auto (project file wins when present)
    core: [todo_write]   # extra always-eager tools
    maxWarmTools: 8      # cap for dynamically injected tools (search fills free slots; describe/call evict LRU)
```

Tool groups, the matcher, and preload live in the runtime file (`~/.dsh/dsh-tool-search.json` for user scope):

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

- `groups`: exact tool names and/or name prefixes; a tool belongs to the first matching group.
- `matcher`: an OpenAI-compatible `/v1/rerank` endpoint — the only matcher type. The optional `instruction` is sent to the rerank model to bias matching toward the user's requested action; `tool_search` returns setup guidance until a matcher is configured.
- `preload`: optional; when enabled (with a matcher), the session's first turn semantically preloads the top-K matching tools into the eager set.
- The file is watched by mtime and hot-reloads; changes take effect on the next turn.

## Bridge tools

| Tool | Purpose |
| --- | --- |
| `tool_search(query, limit?)` | Search the deferred catalog (rerank, keyword fallback) and return ranked `{name, description, group}` matches; matches fill free warm slots in the visible context without evicting existing warm tools |
| `tool_describe(name)` | Load the full schema of one deferred tool; the tool is injected into the visible context |
| `tool_call(name, arguments)` | Invoke a deferred tool by real name; approvals/guards/events use the real tool; the result keeps the nested tool's content, metadata, deferred contexts and turn conclusion; the tool is injected into the visible context |

## Design notes & pitfalls

- Slimming only rewrites the **model-visible surface** (`system-prompt/assemble`); the registry stays complete, so deferred tools remain executable.
- The bridge, the two setup tools, and `skill` are always eager and never defer themselves.
- **PTC (`run_code`) scopes keep the transport, not the declarations.** Such a scope's wire table is collapsed to `run_code` alone, with every declaration moved into the `tools:sdk` prompt section — the tokens this plugin exists to slim. The plugin leaves that table alone (replacing it deleted `run_code` from the prompt) and re-renders the section instead: the eager core plus the bridge tools, with the deferred catalog injected as a runtime context under a `run_code`-aware header. The section's generator is read from its own text (`interface ToolArgsMap` = TypeScript, `TypedDict` = Python); text from an unknown generator is left untouched rather than rewritten in the wrong language. A `both` scope keeps `run_code` eager (the bridge refuses to invoke it by name) and gets the same declaration rewrite; native sessions are unaffected.
- **dsh 0.2.1-rc.3 moved two seams under this plugin.** The PTC generators now live in `@deepseek-ai/dsh-tool-executor-ptc` and are no longer exported by `@deepseek-ai/dsh-tools`, so they are resolved with a dynamic import at run time — newest package first, `dsh-tools` as the fallback, and a harness carrying neither loads the plugin with the section rewrite disabled instead of failing the import graph. That release also hands the waterfall only `sections`/`contexts`/`variables` and appends its own tool table afterwards, so an assembly without a table of its own is returned untouched: on such a host the plugin ships the declaration rewrite and the injected catalog, and the table slimming applies to earlier releases. On 0.2.1-rc.4, 0.2.2-alpha.2, 0.2.2-rc.1, 0.2.2-rc.3 and 0.2.2-rc.5 the same split is total: native schemas belong to the host's tool executor, and the step's `ResolvedToolSet` (`context.toolSet`) is threaded into every catalog and declaration lookup so tools a step did not admit are never disclosed. 0.2.2-rc.1, 0.2.2-rc.3 and 0.2.2-rc.5 left those seams untouched — rc.3's tools additions (structured approval and guard error identities, `ToolContextUnavailableError`, concurrency-safe declarations) and rc.5's new `CONTENT_REFUSED` LLM failure code are additive — so v0.1.10, v0.1.11 and v0.1.12 are manifest-only releases.
- Keyword matching is only a **fallback**: rerank is the primary ranking; without a matcher or on rerank failure, search degrades to keyword matching (exact name > name tokens > group name > description tokens) and never errors. Query tokens come from `Intl.Segmenter` word boundaries (so `git_status` stays one token while Chinese words split into words) plus bilingual synonym groups.
- **Search fills, it does not evict.** `tool_search` returns a page of matches, so warming the whole page with LRU eviction would push out the tools the model just described or called. Search therefore fills only free warm slots in rank order and leaves existing warm entries untouched; `tool_describe`, `tool_call`, and preload keep LRU warming under `maxWarmTools`.
- **dsh 0.3.0-rc.1 stopped deciding tools at step time and started deciding them per agent, so the plugin now mounts its catalog on the agent instead of on the table.** Providers add tools per Agent and `ctx.tools` routes among them; tool executors became root registries, so the waterfall still receives no tool table (`sections`/`contexts`/`variables` only) and the host appends its own afterwards. The plugin therefore restricts the agent through `agent.ctx.tools.restrict()`, which filters only the tools the agent *inherits* — never the plugin's own registrations — and lifts that restriction for the duration of `tool_call`, so a deferred tool is registered and executable when the nested execution re-enters the registry. `tools/change` fires for that restriction too, so refreshes the plugin itself triggers are dropped rather than re-entering. `ctx.tools.execute` is now batch-only (`calls`/`signal`/`agent`, no single-call form or double cast), `ToolCallParent` carries a `host` target instead of a serialized call, and the PTC generators live in `@deepseek-ai/dsh-tool-registry-ptc` (formerly `-tool-executor-ptc`). Table slimming therefore applies only where the host's assembly still carries its own table; an assembly without one gets the declaration rewrite and the injected catalog. dsh 0.3.0-rc.2 changed none of these seams — its only non-comment source edits in `packages/` were the cua bundle migration, the plugin-manager/`official-bundles` additions, and an `agent-loop` change that turns the rc.1 `agents` config outright rejection into an ignored-with-warning setting — so v0.1.14 is a manifest-only release. Concurrent `tools/change` notices, assemblies and warm-set updates for one agent now run through a per-agent lane, and each refresh snapshots the catalog by merging the agent's scoped view with the rows already known and the unscoped registry listing, so a remount arriving while the prior restriction is still installed can no longer mistake the narrowed visible set for the catalog and lift the restriction. A deferred `tool_call` keeps its restriction lifted only for its own dispatch (nesting-counted) and restores a freshly computed restriction afterwards if the directory changed meanwhile.
- **A strict PTC scope's `run_code` entry is the transport, not a deferred binding.** The PTC root registry answers `ctx.tools.getAll(agent)` with just its program entry (`run_code`), and `tools.restrict()` rejects reserved PTC program entries. The plugin therefore drops that entry from the catalog snapshot before merging the SDK declarations and never names it in the restriction, so a new strict PTC agent assembles its first step instead of failing with `tools.restrict() cannot name reserved PTC program entry "run_code"`. dsh 0.3.0-rc.3 changed none of these seams — its only non-comment source edits in `packages/` were computer-use/app-cast, preset `chat.patch.yml` rows, an optional `tool-registry-native` `allow` filter, ui-approval's reject countdown, user-questions deadline handling, liveshare endpoint classification and extension catalogs — so v0.1.18 is a manifest-only release plus this regression fix. dsh 0.3.0-rc.4 also changed none of these seams — between rc.3 and rc.4 only the release version bump and a `fix(bash)` backport (tool-bash runtime descriptions, terminal-card-model) landed, with no upgrade guides — so v0.1.19 is a manifest-only release.
- **dsh 0.4.0-alpha.1 renders the PTC SDK section as Markdown.** Tool declarations became Markdown `Available` tool blocks with a signature fence instead of `ToolArgsMap` interfaces. The plugin recognizes, parses, and filters both old interfaces and Markdown blocks; v0.1.21 declares the 0.4 line and keeps the 0.3 formats working.
- **dsh 0.4.0-rc.1 keeps the Markdown SDK section and the `renderToolsSdk(schemas, programFormat)` signature introduced in alpha.1.** The rc.1 host's only seam change since alpha.1 is upstream `declare module` targets moving to `@deepseek-ai/dsh-llm/types` (the plugin has none) and the Python SDK renderer no longer being exported (the plugin keeps the legacy branch), so v0.1.22 is a manifest-only release: devDeps move to 0.4.0-rc.1 with cordis ~4.3.0 and schemastery ~3.21.0, peer and engines ranges append `^0.4.0-rc.1` / `~4.3.0` / `~3.21.0`, and the optional `@deepseek-ai/dsh-tool-executor-ptc` peer keeps its old range because it was renamed in 0.3.0 and has no 0.4 line; the lockfile and `node_modules` are rebuilt from scratch.
- **v0.1.23 folds upstream PR #9 and the safe parts of PR #3 into main.** `matcher.instruction` is now an optional config field forwarded to `/v1/rerank` (PR #9). Result fidelity and robustness follow from PR #3: `tool_call` mirrors nested rendered content, presentation metadata, deferred contexts, turn conclusion, and structured failures (matched by `exec.token` through `tools/execute`, because a failed nested call reaches the bridge as a `ToolBatchResult` rather than a thrown error); malformed rerank payloads throw instead of returning partial data, non-integer indexes and non-finite scores are dropped, duplicate catalog names keep their first entry, and keyword search handles Chinese words and synonyms; `withManifest` replaces any stale manifest context instead of appending a second one; catalog snapshots only fall back to the unscoped listing for rows hidden by the plugin's own restriction, so a tool hidden upstream is not resurrected by a remount refresh.
- **v0.1.24 fixes first-turn full-catalog exposure after a restart or session resume (issue #12).** The `agent/created` mount now returns its promise, so the host's serialized event channel waits for the agent restriction before the first assembly; an agent whose mount was missed is remounted inside assembly when the catalog snapshot no longer matches its live tools; `tools/change` absorbs late registrations synchronously into every mounted catalog and re-restricts a deferred disclosure until it closes. Six regressions in `tests/remount-race.spec.ts` cover awaited mounts, missed mounts, per-agent tool addition and removal without `tools/change`, and late registrations during global change or a deferred dispatch.
- **dsh 0.4.0-rc.2 changes no seam this plugin consumes.** Its non-comment source changes since rc.1 are limited to the client UI and `packages/util/file-operations/src/index.ts` (new text files on POSIX default to 0644 subject to umask, `writeBytes` uses 0600, replacements preserve file modes, moves preserve the source mode bits); the only new upgrade guide is `v0.4.0-rc.2/new-text-file-permissions`, and the tools, agent, session, system-prompt, PTC and skill sources are unchanged. Host cordis 4.3.0 / schemastery 3.21.0 are the same as rc.1, so v0.1.25 is a manifest-only release: version, `engines.dsh` and peer ranges append `^0.4.0-rc.2`, devDeps move to 0.4.0-rc.2, and the lockfile and `node_modules` are rebuilt from scratch.
- **The manifest declares `engines.dsh` instead of letting the peer ranges speak for compatibility.** 0.3.0 renamed the PTC package, so the old `@deepseek-ai/dsh-tool-executor-ptc` peer has no 0.3 line to point at — no honest range exists for it — while the install-time gate reads `engines.dsh` in preference to every peer and only falls back to the peers (optional ones included) when that field is absent. Declaring the supported host lines once, there, keeps a 0.3.0 install from being rejected over a package name that was replaced.
- See [DESIGN.md](DESIGN.md) for the full architecture.

## Links

- [GitHub](https://github.com/Letter2025/dsh-tool-search)
- [npm](https://www.npmjs.com/package/dsh-tool-search)
- [Design doc](DESIGN.md)

## License

MIT
