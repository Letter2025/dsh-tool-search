import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptAssembly, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { Session } from '@deepseek-ai/dsh-session'
import { snapshotCatalog, describeTool, buildCatalogView } from './catalog.ts'
import { FORCED_EAGER, groupFor } from './groups.ts'
import { BRIDGE_NAMES } from './bridge.ts'
import { keywordSearch, searchCatalog } from './matcher.ts'
import { RuntimeConfigStore } from './config.ts'
import { applyDisclosure, budgetFor, computeDisclosure, computeTier, withManifest, type DisclosureResult } from './disclosure.ts'
import { isPtcOnlyAssembly, PTC_TRANSPORT_TOOL, transportNamesIn } from './ptc.ts'
import { applySdkSection, filterSdkDeclarations, parseSdkDeclarations, PTC_MANIFEST_HEADER, SDK_SECTION, sdkSchemas } from './sdk.ts'
import { estimateTokens } from './catalog.ts'
import { buildGroupedManifest } from './groups.ts'
import type {
  CatalogEntry,
  CatalogView,
  RuntimeFileConfig,
  SearchOutcome,
  ToolGroupSpec,
  ToolSearchConfig,
  UpdateConfigInput,
  UpdateConfigResult,
  WarmMode,
} from './types.ts'
import { validateGroups } from './groups.ts'

/** Extract the last non-empty user text from a session, or `''` when none. */
function lastUserText(session: Session): string {
  const derive = (session as unknown as { deriveMessages?: () => readonly unknown[] }).deriveMessages
  if (derive === undefined) return ''
  const messages = derive.call(session)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | null | undefined
    if (message?.role !== 'user') continue
    const content = message.content
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const block = content[j] as { type?: unknown; text?: unknown } | null | undefined
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return block.text
      }
    }
  }
  return ''
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** The agent behind a scope key, when the runtime supplied one. */
function agentOf(scope: object | undefined): Agent | undefined {
  if (scope === undefined || scope === null) return undefined
  const candidate = scope as Partial<Agent>
  return candidate.session !== undefined ? (scope as Agent) : undefined
}

/** The session workspace of an agent, when the session carries one. */
function cwdOf(agent: Agent | undefined): string | undefined {
  return agent?.session.header.cwd
}

/**
 * The dsh-tool-search engine: resolves runtime config, computes the slimmed
 * model-visible tool surface per assembly, serves the bridge and setup tools,
 * and maintains the per-session warm set that dynamically injects discovered
 * tools back into the visible context. One instance per plugin load.
 */
type AssemblySurface = PromptPresentation & { tools?: ToolSchema[] }

/** One assembly's slimming decision: what the model may call, and its catalog text. */
interface DisclosureDecision {
  /** The surface the model should see (eager tools, bridges, manifest). */
  readonly disclosure: DisclosureResult
  /** Every tool name the decision keeps directly callable. */
  readonly allowed: Set<string>
}

/** One mounted agent's installed restriction and the names it denies. */
interface ToolMount {
  /** Lifts the restriction; the exact disposer the registry returned. */
  readonly dispose: () => void
  /** Deferred tool names this mount hides from the agent's declarations. */
  readonly deny: readonly string[]
}

/**
 * Whether an installed deny list already matches a freshly computed one.
 * @param current - the installed list, if a restriction is mounted.
 * @param next - the list the caller is about to install.
 * @returns true when both hold the same names.
 */
function sameNames(current: readonly string[] | undefined, next: readonly string[]): boolean {
  if (current === undefined || current.length !== next.length) return false
  const installed = new Set(current)
  return next.every(name => installed.has(name))
}

export class ToolSearchEngine {
  /** Session id → tool name → last-use sequence (warm set, LRU-bounded). */
  private readonly warm = new Map<string, Map<string, number>>()
  /** Sessions whose preload already ran. */
  private readonly preloadedSessions = new Set<string>()
  /**
   * Mounted agents whose deferred tools are restricted away. Tool declarations
   * belong to the host's per-agent provider, so hiding a tool is a restriction
   * on the agent's own scope rather than a rewrite of the assembly table.
   */
  private readonly mounts = new Map<Agent, ToolMount>()
  /**
   * Full catalog rows per mounted agent, captured before that agent's
   * restriction lands. Restrictions narrow every scoped read, so a mounted
   * agent's catalog is only readable here.
   */
  private readonly mountedRows = new Map<Agent, CatalogEntry[]>()
  /**
   * Mounted agents whose catalog lives in the generated `tools:sdk` section.
   * A strict `ptc` root exposes only the `run_code` entry through `ctx.tools`,
   * so such an agent's `mountedRows` comes from its own SDK declarations.
   */
  private readonly ptcAgents = new Set<Agent>()
  /**
   * Nesting depth of the engine's own `restrict()` and disposer calls. The
   * registry emits `tools/change` for a scoped restriction change, so a refresh
   * started from that event must not re-enter while the engine is the producer.
   */
  private quiet = 0
  private warmSeq = 0

  constructor(
    private readonly ctx: Context,
    private readonly config: ToolSearchConfig,
    private readonly store: RuntimeConfigStore,
  ) {}

  /**
   * Mount one agent: capture its full catalog and install the deny restriction
   * that keeps long-tail tools out of its declarations.
   * @param agent - the agent whose scope carries the restriction.
   */
  async mountAgent(agent: Agent): Promise<void> {
    await this.remount(agent)
  }

  /**
   * Lift one agent's restriction and forget its catalog snapshot.
   * @param agent - the disposed agent.
   */
  unmountAgent(agent: Agent): void {
    this.clearRestriction(agent)
    this.mountedRows.delete(agent)
    this.ptcAgents.delete(agent)
  }

  /** Re-read every mounted agent's catalog and reinstall its restriction. */
  async refreshAgents(): Promise<void> {
    if (this.quiet > 0) return
    for (const agent of [...this.mountedRows.keys()]) await this.remount(agent)
  }

  /**
   * Transform one settled assembly: re-render the `tools:sdk` declarations for
   * the disclosed surface and append the tiered manifest as a runtime context
   * (sections may be clobbered by a complete prompt; contexts survive). A strict
   * `ptc` scope keeps its collapsed tool table — the `run_code` transport — and
   * is slimmed through the SDK section instead. A caller that supplies its own
   * table also gets it narrowed, but the harness owns native declarations: the
   * mounted agent-level restriction is what actually hides deferred tools.
   * Tier 0 returns the assembly untouched.
   * @param assembly - the settled assembly from the waterfall chain.
   * @param scope - the calling agent (or undefined for the global view).
   * @returns the transformed assembly.
   */
  async assemble(assembly: AssemblySurface, scope: object | undefined): Promise<AssemblySurface> {
    // A strict `ptc` scope owns its tool table: `dsh-tools` collapses it to the
    // `run_code` transport and moves every declaration into `tools:sdk`.
    // Replacing the table would delete `run_code` from the prompt, so that path
    // keeps the table and slims the declarations instead.
    const ptc = isPtcOnlyAssembly(assembly)
    // The waterfall receives the presentation alone; the host's tool provider
    // appends the declarations afterwards, so a table rewrite never reaches the
    // prompt. Restricting the agent's scope is the path that does.
    const ownsTable = Array.isArray(assembly.tools)
    const agent = agentOf(scope)
    // A strict `ptc` scope carries its catalog in the SDK section: its root
    // answers `ctx.tools` with the transport alone, so the section is the only
    // place the declared program bindings can be read.
    const ptcScope = ptc && agent !== undefined
    // A scope the plugin did not mount keeps the surface the host built for it:
    // no restriction is installed there, so a manifest would list tools the
    // model can already call directly.
    const mounted = agent !== undefined && (this.mounts.has(agent) || this.mountedRows.has(agent))
    if (!ownsTable && !mounted && !ptcScope) return assembly
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const groups = runtime.config.groups ?? []
    if (ptcScope) this.syncPtcCatalog(agent, assembly, groups)
    const entries = this.catalogFor(agent, groups)
    const transport = transportNamesIn(assembly)
    const decision = await this.decide(agent, entries, runtime.config, transport, ptc ? PTC_MANIFEST_HEADER : undefined)
    if (decision === undefined) {
      this.clearRestriction(agent)
      return assembly
    }
    this.installRestriction(agent, entries, decision.allowed, ptcScope)
    if (ptc) {
      // The declarations are the host's own text: dropping the deferred member
      // blocks keeps every eager declaration byte-identical, which a re-render
      // from catalog rows cannot (a PTC scope exposes no parameter schemas).
      return withManifest(this.withDeclarations(assembly, decision.allowed), decision.disclosure.manifest)
    }
    const declared = sdkSchemas(decision.disclosure.tools, name => this.ctx.tools.get(name, agent)?.output.schema)
    if (!ownsTable) return withManifest(assembly, decision.disclosure.manifest)
    return await applySdkSection(applyDisclosure(assembly as PromptAssembly, decision.disclosure), declared)
  }

  /**
   * Search the deferred catalog. Uses the configured rerank matcher when
   * present; falls back to keyword matching when absent or on rerank failure,
   * so `tool_search` never dead-ends. Also fills free warm slots with the
   * matched tools (dynamic injection); tools already warm are never evicted.
   * @param query - the model's search query.
   * @param limit - requested result count (clamped to config bounds).
   * @param scope - the calling agent.
   * @returns matches plus the ranking mode used.
   */
  async search(query: string, limit: number | undefined, scope: object | undefined): Promise<SearchOutcome> {
    const agent = agentOf(scope)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const entries = this.catalogFor(agent, runtime.config.groups ?? [])
    const eager = await this.eagerNames(agent, entries, runtime.config)
    const deferred = entries.filter(entry => !eager.has(entry.name))
    const bounded = Math.min(Math.max(limit ?? this.config.searchDefaultLimit, 1), this.config.maxSearchLimit)
    const matcher = runtime.config.matcher
    if (matcher === undefined) {
      const matches = keywordSearch(query, deferred, bounded)
      this.warmTools(agent, matches.map(match => match.name), 'fill')
      return {
        matches,
        mode: 'keyword',
        hint: 'no rerank matcher configured: run the tool-slimmer-setup skill to configure one for semantic ranking',
      }
    }
    try {
      const matches = await searchCatalog(matcher, query, deferred, bounded, this.config.matcherTimeoutMs)
      this.warmTools(agent, matches.map(match => match.name), 'fill')
      return { matches, mode: 'rerank' }
    } catch (error) {
      this.ctx.logger.warn(`dsh-tool-search: rerank failed, falling back to keyword matching: ${errorMessage(error)}`)
      const matches = keywordSearch(query, deferred, bounded)
      this.warmTools(agent, matches.map(match => match.name), 'fill')
      return {
        matches,
        mode: 'keyword',
        hint: `rerank failed (${errorMessage(error)}); fell back to keyword matching`,
      }
    }
  }

  /**
   * Resolve the full schema of one catalog tool and warm it into the session.
   * @param name - the tool name.
   * @param scope - the calling agent.
   * @returns the model-facing schema fields, or `undefined` when unknown.
   */
  describe(name: string, scope: object | undefined): { name: string; description: string; parameters: ToolSchema['parameters']; declaration?: string } | undefined {
    const agent = agentOf(scope)
    const entries = this.catalogFor(agent, [])
    const schema = describeTool(entries, name)
    if (schema !== undefined) this.warmTools(agent, [name])
    return schema
  }

  /** The grouped catalog view the setup skill reads to propose grouping. */
  async catalogView(scope: object | undefined): Promise<CatalogView> {
    const agent = agentOf(scope)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const entries = this.catalogFor(agent, runtime.config.groups ?? [])
    const eager = await this.eagerNames(agent, entries, runtime.config)
    const deferredNames = new Set(entries.filter(entry => !eager.has(entry.name)).map(entry => entry.name))
    return buildCatalogView(entries, deferredNames)
  }

  /**
   * Whether a tool is part of the model's catalog, deferred or eager. A denied
   * tool stays in the catalog and reachable through `tool_call` even though the
   * agent's declarations no longer carry it.
   * @param name - the tool name to look up.
   * @param scope - the calling agent.
   * @returns true when the name belongs to the catalog.
   */
  knowsTool(name: string, scope: object | undefined): boolean {
    return this.catalogFor(agentOf(scope), []).some(entry => entry.name === name)
  }

  /**
   * Run a deferred tool with the agent's restriction lifted, so `tool_call` can
   * dispatch a tool this agent's declarations do not carry. The restriction is
   * reinstalled even when the call throws.
   * @param agent - the agent owning the restriction; with none, `run` is called directly.
   * @param run - the dispatch to perform.
   * @returns whatever `run` returns.
   */
  async withDeferredVisible<T>(agent: Agent | undefined, run: () => Promise<T>): Promise<T> {
    const mount = agent === undefined ? undefined : this.mounts.get(agent)
    if (agent === undefined || mount === undefined) return run()
    this.clearRestriction(agent)
    try {
      return await run()
    } finally {
      this.restoreRestriction(agent, mount.deny)
    }
  }

  /**
   * Reapply the mounted restriction after a warm-set change, so the next model
   * step's declarations carry the newly warm tools.
   * @param agent - the agent whose warm set changed.
   */
  async syncWarm(agent: Agent | undefined): Promise<void> {
    if (agent === undefined) return
    const rows = this.mountedRows.get(agent)
    if (rows === undefined) return
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const decision = await this.decide(agent, rows, runtime.config)
    if (decision === undefined) {
      this.clearRestriction(agent)
      return
    }
    this.installRestriction(agent, rows, decision.allowed, this.ptcAgents.has(agent))
  }

  /**
   * Validate and persist a runtime config update, then drop stale caches.
   * @param input - groups/matcher/preload/core changes and the target scope.
   * @param scope - the calling agent (drives the default scope and workspace).
   * @returns the written path, effective scope, and a summary for the model.
   */
  async updateConfig(input: UpdateConfigInput, scope: object | undefined): Promise<UpdateConfigResult> {
    const agent = agentOf(scope)
    const current = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const target = input.scope ?? current.scope
    if (input.groups !== undefined) {
      const reason = validateGroups(input.groups)
      if (reason !== undefined) throw new Error(`invalid groups: ${reason}`)
    }
    const next: RuntimeFileConfig = {
      ...current.config,
      ...input.groups !== undefined ? { groups: input.groups } : {},
      ...input.matcher !== undefined ? { matcher: input.matcher } : {},
      ...input.preload !== undefined ? { preload: input.preload } : {},
      ...input.core !== undefined ? { core: input.core } : {},
    }
    const path = await this.store.write(target, cwdOf(agent), next)
    this.warm.clear()
    this.preloadedSessions.clear()
    await this.refreshAgents()
    return {
      path,
      scope: target,
      groups: (next.groups ?? []).map(group => ({ name: group.name, tools: [...(group.tools ?? []), ...(group.prefixes ?? [])] })),
      matcherConfigured: next.matcher !== undefined,
      preloadEnabled: next.preload?.enabled === true,
    }
  }

  /**
   * Add tools to a session's warm set, bounded by `maxWarmTools`. With `lru`
   * (the default), new tools evict the least-recently-warmed ones beyond the
   * cap. With `fill`, only free slots are filled in result order: existing
   * warm tools are never evicted or reordered, and names already warm are
   * skipped. Warm tools are injected into the visible context on subsequent
   * assemblies.
   * @param agent - the owning agent (warmth is per session).
   * @param names - tool names to warm.
   * @param mode - `lru` for explicit describe/call and preload; `fill` for search.
   */
  warmTools(agent: Agent | undefined, names: readonly string[], mode: WarmMode = 'lru'): void {
    const session = agent?.session
    if (session === undefined || names.length === 0) return
    let set = this.warm.get(session.id)
    if (set === undefined) {
      set = new Map<string, number>()
      this.warm.set(session.id, set)
    }
    if (mode === 'fill') {
      if (set.size >= this.config.maxWarmTools) return
      for (const name of names) {
        if (set.has(name)) continue
        if (set.size >= this.config.maxWarmTools) break
        set.set(name, ++this.warmSeq)
      }
      return
    }
    for (const name of names) {
      set.set(name, ++this.warmSeq)
    }
    while (set.size > this.config.maxWarmTools) {
      let oldest: string | undefined
      let oldestSeq = Number.POSITIVE_INFINITY
      for (const [name, seq] of set) {
        if (seq < oldestSeq) {
          oldestSeq = seq
          oldest = name
        }
      }
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }

  /** The names of a session's warm tools, in warm order (oldest first). */
  warmNamesFor(agent: Agent | undefined): readonly string[] {
    if (agent === undefined) return []
    return [...(this.warm.get(agent.session.id) ?? new Map<string, number>()).keys()]
  }

  private async eagerNames(
    agent: Agent | undefined,
    entries: readonly CatalogEntry[],
    runtime: RuntimeFileConfig,
    transport: readonly string[] = [],
  ): Promise<Set<string>> {
    const preload = await this.preloadNames(agent, entries, runtime)
    return new Set<string>([...this.config.core, ...(runtime.core ?? []), ...FORCED_EAGER, ...transport, ...this.warmNamesFor(agent), ...preload])
  }

  /**
   * The catalog rows for one agent. A mounted agent reads its snapshot: the
   * installed restriction narrows every scoped registry read, so the full list
   * survives only in `mountedRows`.
   * @param agent - the calling agent, or undefined for the global view.
   * @param groups - configured groups used to annotate each row.
   * @returns catalog rows in registry order.
   */
  private catalogFor(agent: Agent | undefined, groups: readonly ToolGroupSpec[]): readonly CatalogEntry[] {
    if (agent !== undefined) {
      const cached = this.mountedRows.get(agent)
      if (cached !== undefined) return cached
    }
    return this.catalogSnapshot(agent, groups)
  }

  /**
   * Snapshot one scope's catalog, leaving the host's PTC program entry out.
   * A strict `ptc` root answers `ctx.tools` with its `run_code` transport
   * alone; that entry is the model's direct-call surface, not a deferred tool
   * the bridge may list or a restriction may name (`tools.restrict()` rejects
   * the reserved name).
   * @param agent - the scope to read, or undefined for the global view.
   * @param groups - configured groups used to annotate each row.
   * @returns catalog rows in registry order, without the PTC transport entry.
   */
  private catalogSnapshot(agent: Agent | undefined, groups: readonly ToolGroupSpec[]): CatalogEntry[] {
    return snapshotCatalog(this.ctx.tools.getAll(agent), groups).filter(row => row.name !== PTC_TRANSPORT_TOOL)
  }

  /**
   * Re-read one agent's catalog and reinstall its restriction. The installed
   * restriction is lifted first so the read sees the unrestricted registry.
   * @param agent - the agent to remount.
   */
  private async remount(agent: Agent): Promise<void> {
    this.clearRestriction(agent)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const groups = runtime.config.groups ?? []
    // A strict `ptc` agent keeps the catalog captured from its SDK section: the
    // root never reports the bindings, so re-reading would erase the catalog and
    // drop the restriction with it.
    if (!this.ptcAgents.has(agent)) this.mountedRows.set(agent, this.catalogSnapshot(agent, groups))
    const rows = this.mountedRows.get(agent) ?? []
    const decision = await this.decide(agent, rows, runtime.config)
    if (decision === undefined) return
    this.installRestriction(agent, rows, decision.allowed, this.ptcAgents.has(agent))
  }

  /**
   * Decide one agent's disclosed surface, or nothing when the catalog is small
   * enough to keep whole.
   * @param agent - the calling agent.
   * @param entries - the full catalog rows.
   * @param runtime - the resolved runtime config file.
   * @param transport - tool names the collapsed table already carries.
   * @param header - manifest framing header; defaults to the native one.
   * @returns the decision, or undefined when the surface stays untouched.
   */
  private async decide(
    agent: Agent | undefined,
    entries: readonly CatalogEntry[],
    runtime: RuntimeFileConfig,
    transport: readonly string[] = [],
    header?: string,
  ): Promise<DisclosureDecision | undefined> {
    if (this.config.enabled === 'off') return undefined
    const eager = await this.eagerNames(agent, entries, runtime, transport)
    const deferred = entries.filter(entry => !eager.has(entry.name))
    if (deferred.length === 0) return undefined
    const forced = this.config.enabled === 'on'
    if (!forced && entries.length <= this.config.minCatalogSize) return undefined
    const budget = budgetFor(this.config.thresholdPct, this.config.contextWindow, this.config.listingMaxTokens)
    const tier = computeTier({
      catalogSize: entries.length,
      deferredSize: deferred.length,
      manifestTokens: estimateTokens(buildGroupedManifest(deferred, 'full')),
      namesOnlyTokens: estimateTokens(buildGroupedManifest(deferred, 'names')),
      budget,
      minCatalogSize: this.config.minCatalogSize,
      forced,
    })
    if (tier === 0) return undefined
    return {
      disclosure: computeDisclosure(entries, eager, new Set<string>(BRIDGE_NAMES), tier, header),
      allowed: eager,
    }
  }

  /**
   * Deny this agent's deferred tools on its own scope. Only tools registered on
   * the global registry are denied: a tool another plugin adds to this agent's
   * own scope belongs to that plugin and stays visible.
   * @param agent - the agent whose declarations narrow.
   * @param rows - the agent's full catalog rows.
   * @param allowed - the names the decision keeps callable.
   * @param ptc - whether the catalog came from a strict `ptc` scope's SDK
   *   section, whose bindings the unscoped `ctx.tools` listing never carries.
   */
  private installRestriction(
    agent: Agent | undefined,
    rows: readonly CatalogEntry[],
    allowed: ReadonlySet<string>,
    ptc = false,
  ): void {
    if (agent === undefined || !this.mountedRows.has(agent)) return
    const global = new Set(this.ctx.tools.getAll().map(tool => tool.name))
    // A strict `ptc` root reports only the transport, so its bindings never
    // reach the global listing; every name in that catalog is a registration.
    const deny = rows
      .filter(entry => !allowed.has(entry.name) && entry.name !== PTC_TRANSPORT_TOOL && (ptc || global.has(entry.name)))
      .map(entry => entry.name)
    // An assembly runs every step; an unchanged deny set must not churn the
    // registry (each change emits `tools/change` to every listener).
    if (sameNames(this.mounts.get(agent)?.deny, deny)) return
    this.clearRestriction(agent)
    if (deny.length === 0) return
    this.restoreRestriction(agent, deny)
  }

  /**
   * Lift every restriction this engine installed and forget its state. A
   * restriction lives on the Agent's own scope, so an unloaded plugin that
   * leaked one would keep the Agent narrowed for the life of the process (and
   * the next plugin load would read an already-slimmed catalog).
   */
  dispose(): void {
    for (const agent of [...this.mounts.keys()]) this.clearRestriction(agent)
    this.mountedRows.clear()
    this.ptcAgents.clear()
    this.warm.clear()
    this.preloadedSessions.clear()
  }
  /** Whether this agent's catalog is served from a strict `ptc` SDK section. */
  isPtcAgent(agent: Agent | undefined): boolean {
    return agent !== undefined && this.ptcAgents.has(agent)
  }

  /**
   * Merge a strict `ptc` agent's catalog with the declarations its generated SDK
   * section currently carries. The scope's root answers `ctx.tools.getAll(agent)`
   * with the `run_code` transport alone, so this section is the only surface that
   * lists the declared program bindings. Rows are merged, never replaced: a tool
   * registered after the first assembly (an MCP server that connects mid-session)
   * appears here before any restriction covers it, and the restriction installed
   * from the merged catalog then hides it from later steps.
   * @param agent - the agent whose SDK section carries the catalog.
   * @param assembly - the settled assembly for that agent.
   * @param groups - configured groups used to annotate each row.
   */
  private syncPtcCatalog(agent: Agent, assembly: AssemblySurface, groups: readonly ToolGroupSpec[]): void {
    const section = assembly.sections.find(entry => entry.name === SDK_SECTION)
    if (section === undefined) return
    const declarations = parseSdkDeclarations(section.text)
    if (declarations.length === 0) return
    const rows = this.mountedRows.get(agent) ?? []
    const known = new Set(rows.map(row => row.name))
    const merged = [...rows]
    for (const declaration of declarations) {
      // The SDK renders program bindings, never the `run_code` transport; guard
      // the catalog anyway so a host that declares it cannot turn the reserved
      // entry into a deferred tool.
      if (declaration.name === PTC_TRANSPORT_TOOL) continue
      if (known.has(declaration.name)) continue
      known.add(declaration.name)
      merged.push({
        name: declaration.name,
        description: declaration.description,
        parameters: { type: 'object', properties: {} },
        group: groupFor(declaration.name, groups),
        declaration: declaration.declaration,
      })
    }
    this.ptcAgents.add(agent)
    this.mountedRows.set(agent, merged)
  }

  /**
   * Drop the declarations of deferred tools from a strict `ptc` SDK section.
   * Every kept member block stays byte-identical to the host's own rendering.
   * @param assembly - the settled assembly.
   * @param keep - tool names that stay declared.
   * @returns the assembly with the filtered section, or the same assembly.
   */
  private withDeclarations(assembly: AssemblySurface, keep: ReadonlySet<string>): AssemblySurface {
    const section = assembly.sections.find(entry => entry.name === SDK_SECTION)
    if (section === undefined) return assembly
    const text = filterSdkDeclarations(section.text, keep)
    if (text === section.text) return assembly
    return {
      ...assembly,
      sections: assembly.sections.map(entry => entry.name === SDK_SECTION ? { ...entry, text } : entry),
    }
  }

  /** Install one deny restriction for an agent, replacing any prior one. */
  private restoreRestriction(agent: Agent, deny: readonly string[]): void {
    this.clearRestriction(agent)
    this.quiet += 1
    try {
      this.mounts.set(agent, { dispose: agent.ctx.tools.restrict({ deny: [...deny] }), deny })
    } finally {
      this.quiet -= 1
    }
  }

  /** Lift this agent's restriction, if one is installed. */
  private clearRestriction(agent: Agent | undefined): void {
    if (agent === undefined) return
    const mount = this.mounts.get(agent)
    if (mount === undefined) return
    this.mounts.delete(agent)
    this.quiet += 1
    try {
      mount.dispose()
    } finally {
      this.quiet -= 1
    }
  }

  private async preloadNames(agent: Agent | undefined, entries: readonly CatalogEntry[], runtime: RuntimeFileConfig): Promise<string[]> {
    const preload = runtime.preload
    if (preload?.enabled !== true || runtime.matcher === undefined) return []
    const session = agent?.session
    if (session === undefined || this.preloadedSessions.has(session.id)) return []
    const query = lastUserText(session)
    if (query === '') return []
    this.preloadedSessions.add(session.id)
    try {
      const matches = await searchCatalog(runtime.matcher, query, entries, preload.topK, this.config.matcherTimeoutMs)
      const names = matches.map(match => match.name)
      this.warmTools(agent, names)
      return names
    } catch (error) {
      this.ctx.logger.warn(`dsh-tool-search: preload failed: ${errorMessage(error)}`)
      return []
    }
  }
}
