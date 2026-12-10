import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptAssembly, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { snapshotCatalog, describeTool, buildCatalogView } from './catalog.ts'
import { FORCED_EAGER } from './groups.ts'
import { BRIDGE_NAMES } from './bridge.ts'
import { keywordSearch, searchCatalog } from './matcher.ts'
import { RuntimeConfigStore } from './config.ts'
import { applyDisclosure, budgetFor, computeDisclosure, computeTier, withManifest } from './disclosure.ts'
import { isPtcOnlyAssembly, transportNamesIn } from './ptc.ts'
import { applySdkSection, PTC_MANIFEST_HEADER, sdkSchemas } from './sdk.ts'
import { estimateTokens } from './catalog.ts'
import { buildGroupedManifest } from './groups.ts'
import type {
  CatalogEntry,
  CatalogView,
  RuntimeFileConfig,
  SearchOutcome,
  ToolSearchConfig,
  UpdateConfigInput,
  UpdateConfigResult,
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

export class ToolSearchEngine {
  /** Session id → tool name → last-use sequence (warm set, LRU-bounded). */
  private readonly warm = new Map<string, Map<string, number>>()
  /** Sessions whose preload already ran. */
  private readonly preloadedSessions = new Set<string>()
  private warmSeq = 0
  private syncing = false
  private warnedNoScopedTools = false
  private warnedUndeliveredManifest = false
  /** Scope → restriction state & disposer. */
  private readonly scopes = new Map<object, {
    scopeHandle?: ReturnType<typeof createScope> | undefined
    disposer?: (() => void) | undefined
    runtime?: RuntimeFileConfig | undefined
    denySignature?: string | undefined
  }>()

  constructor(
    private readonly ctx: Context,
    private readonly config: ToolSearchConfig,
    private readonly store: RuntimeConfigStore,
  ) {}

  /**
   * Ensure a scoped context exists for this scope and its tool restrictions
   * reflect the current eager and warm sets. Guarded by a deterministic
   * deny-signature check so repeated calls with an unchanged deny set are no-ops.
   */
  syncRestrictions(scope: object | undefined, runtime?: RuntimeFileConfig): void {
    if (scope === undefined || scope === null) return
    if (this.config.enabled === 'off') {
      const state = this.scopes.get(scope)
      if (state !== undefined) {
        this.clearRestriction(state)
      }
      return
    }

    const agent = agentOf(scope)
    let state = this.scopes.get(scope)
    if (state === undefined) {
      state = {}
      this.scopes.set(scope, state)
    }
    state.runtime = runtime ?? this.store.resolveSync(this.config.configScope, cwdOf(agent)).config
    const effectiveRuntime = state.runtime ?? {}
    const agentCtx = (agent as unknown as { ctx?: Context })?.ctx ?? (scope as unknown as { ctx?: Context })?.ctx
    let scopedCtx = agentCtx
    if (scopedCtx === undefined) {
      if (state.scopeHandle === undefined) {
        state.scopeHandle = createScope(this.ctx, scope)
      }
      scopedCtx = state.scopeHandle.ctx
    }
    const scopedTools = ((scopedCtx as unknown as { get?(name: string): unknown }).get?.('tools') ??
      (scopedCtx as unknown as { tools?: unknown }).tools) as
      | { restrict(filter: { deny?: string[]; allow?: string[] }): () => void }
      | undefined
    if (scopedTools === undefined) {
      if (!this.warnedNoScopedTools) {
        this.warnedNoScopedTools = true
        this.ctx.logger.warn('dsh-tool-search: unable to attach scoped tool restrictions; native tool schemas will not be slimmed')
      }
      return
    }
    const entries = snapshotCatalog(this.ctx.tools.schemas(undefined), effectiveRuntime.groups ?? [])
    const forced = this.config.enabled === 'on'
    if (!forced && entries.length <= this.config.minCatalogSize) {
      this.clearRestriction(state)
      return
    }

    const eager = this.eagerNamesSync(agent, entries, effectiveRuntime)
    const allRegistered = this.ctx.tools.definitions().map(d => d.name).filter(name => name !== 'run_code')
    const deferred = allRegistered.filter(name => !eager.has(name))

    const globalNames = new Set(this.ctx.tools.definitions().map(d => d.name))
    const restrictable = (this.ctx.tools as unknown as { view?(s?: object): { restrictableNames?: Set<string> } }).view?.(scope)?.restrictableNames
    const validDeny = deferred
      .filter(name => (restrictable !== undefined ? restrictable.has(name) : globalNames.has(name)) && name !== 'run_code')
      .sort()
    const nextSignature = validDeny.join('\0')
    if (state.denySignature === nextSignature) {
      return
    }

    this.syncing = true
    try {
      if (state.disposer !== undefined) {
        state.disposer()
        state.disposer = undefined
      }
      if (validDeny.length > 0) {
        state.disposer = scopedTools.restrict({ deny: validDeny })
      }
      state.denySignature = nextSignature
    } catch (error) {
      state.denySignature = undefined
      this.ctx.logger.warn(`dsh-tool-search: failed to restrict tools: ${errorMessage(error)}`)
    } finally {
      this.syncing = false
    }
  }

  /** Re-sync restrictions for all tracked scopes (e.g. after late `tools/change` registrations). */
  syncAllScopes(): void {
    if (this.syncing) return
    for (const scopeKey of [...this.scopes.keys()]) {
      this.syncRestrictions(scopeKey)
    }
  }

  private clearRestriction(state: { disposer?: (() => void) | undefined; denySignature?: string | undefined }): void {
    if (state.disposer === undefined && state.denySignature === undefined) return
    this.syncing = true
    try {
      if (state.disposer !== undefined) {
        state.disposer()
        state.disposer = undefined
      }
      state.denySignature = undefined
    } finally {
      this.syncing = false
    }
  }

  /** Dispose scope state when an agent is disposed. */
  disposeScope(scope: object | undefined): void {
    if (scope === undefined || scope === null) return
    const state = this.scopes.get(scope)
    if (state !== undefined) {
      this.clearRestriction(state)
      state.scopeHandle?.dispose()
      this.scopes.delete(scope)
    }
  }

  /**
   * Transform one settled assembly: replace `assembly.tools` with the eager
   * core, bridge tools, and warm tools, re-render the `tools:sdk` declarations
   * for that same surface, and append the tiered manifest as a runtime context
   * (sections may be clobbered by a complete prompt; contexts survive). A strict
   * `ptc` scope keeps its collapsed tool table — the `run_code` transport — and
   * is slimmed through the SDK section instead. Tier 0 returns the assembly
   * untouched. Idempotent: the catalog is re-read from the registry on every
   * call.
   * @param assembly - the settled assembly from the waterfall chain.
   * @param scope - the calling agent (or undefined for the global view).
   * @returns the transformed assembly.
   */
  async assemble(assembly: AssemblySurface, scope: object | undefined, _toolSet?: ResolvedToolSet): Promise<AssemblySurface> {
    // A strict `ptc` scope owns its tool table: `dsh-tools` collapses it to the
    // `run_code` transport and moves every declaration into `tools:sdk`.
    // Replacing the table would delete `run_code` from the prompt, so that path
    // keeps the table and slims the declarations instead.
    const ptc = isPtcOnlyAssembly(assembly)
    // From dsh 0.2.1-rc.3 the waterfall receives the presentation alone and the
    // host appends its own tool table afterwards, so a scope without a table of
    // its own keeps the declarations it was given: only the sections and
    // contexts this hook returns are authoritative, and a table rewrite is a
    // silent no-op the plugin must not rely on.
    const ownsTable = Array.isArray(assembly.tools)
    const agent = agentOf(scope)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    if (scope !== undefined) {
      this.syncRestrictions(scope, runtime.config)
    }
    const groups = runtime.config.groups ?? []
    const entries = snapshotCatalog(this.ctx.tools.schemas(undefined), groups)
    const eager = await this.eagerNames(agent, entries, runtime.config, transportNamesIn(assembly))
    const deferred = entries.filter(entry => !eager.has(entry.name))
    if (deferred.length === 0) return assembly
    const forced = this.config.enabled === 'on'
    if (!forced && entries.length <= this.config.minCatalogSize) return assembly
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
    const disclosure = computeDisclosure(entries, eager, new Set<string>(BRIDGE_NAMES), tier, ptc ? PTC_MANIFEST_HEADER : undefined)
    const declared = sdkSchemas(disclosure.tools, name => this.ctx.tools.get(name, undefined)?.output.schema)
    if (ptc) return withManifest(await applySdkSection(assembly, declared), disclosure.manifest)
    if (!ownsTable) {
      if (scope === undefined) {
        if (!this.warnedUndeliveredManifest) {
          this.warnedUndeliveredManifest = true
          this.ctx.logger.warn('dsh-tool-search: host owns the native tool table and assemble was called without a scope; native slimming and manifest delivery were skipped')
        }
        return assembly
      }
      return withManifest(assembly, disclosure.manifest)
    }
    return await applySdkSection(applyDisclosure(assembly as PromptAssembly, disclosure), declared)
  }

  /**
   * Search the deferred catalog. Uses the configured rerank matcher when
   * present; falls back to keyword matching when absent or on rerank failure,
   * so `tool_search` never dead-ends. Also warms the matched tools into the
   * session's visible set (dynamic injection).
   * @param query - the model's search query.
   * @param limit - requested result count (clamped to config bounds).
   * @param scope - the calling agent.
   * @returns matches plus the ranking mode used.
   */
  async search(query: string, limit: number | undefined, scope: object | undefined): Promise<SearchOutcome> {
    const agent = agentOf(scope)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const entries = snapshotCatalog(this.ctx.tools.schemas(undefined), runtime.config.groups ?? [])
    const eager = await this.eagerNames(agent, entries, runtime.config)
    const deferred = entries.filter(entry => !eager.has(entry.name))
    const bounded = Math.min(Math.max(limit ?? this.config.searchDefaultLimit, 1), this.config.maxSearchLimit)
    const matcher = runtime.config.matcher
    if (matcher === undefined) {
      const matches = keywordSearch(query, deferred, bounded)
      this.warmTools(agent, matches.map(match => match.name))
      return {
        matches,
        mode: 'keyword',
        hint: 'no rerank matcher configured: run the tool-slimmer-setup skill to configure one for semantic ranking',
      }
    }
    try {
      const matches = await searchCatalog(matcher, query, deferred, bounded, this.config.matcherTimeoutMs)
      this.warmTools(agent, matches.map(match => match.name))
      return { matches, mode: 'rerank' }
    } catch (error) {
      this.ctx.logger.warn(`dsh-tool-search: rerank failed, falling back to keyword matching: ${errorMessage(error)}`)
      const matches = keywordSearch(query, deferred, bounded)
      this.warmTools(agent, matches.map(match => match.name))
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
  describe(name: string, scope: object | undefined): { name: string; description: string; parameters: ToolSchema['parameters'] } | undefined {
    const agent = agentOf(scope)
    const entries = snapshotCatalog(this.ctx.tools.schemas(undefined), [])
    const schema = describeTool(entries, name)
    if (schema !== undefined) this.warmTools(agent, [name])
    return schema
  }

  /** The grouped catalog view the setup skill reads to propose grouping. */
  async catalogView(scope: object | undefined): Promise<CatalogView> {
    const agent = agentOf(scope)
    const runtime = await this.store.resolve(this.config.configScope, cwdOf(agent))
    const entries = snapshotCatalog(this.ctx.tools.schemas(undefined), runtime.config.groups ?? [])
    const eager = await this.eagerNames(agent, entries, runtime.config)
    const deferredNames = new Set(entries.filter(entry => !eager.has(entry.name)).map(entry => entry.name))
    return buildCatalogView(entries, deferredNames)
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
    for (const state of this.scopes.values()) {
      state.runtime = undefined
    }
    this.syncAllScopes()
    return {
      path,
      scope: target,
      groups: (next.groups ?? []).map(group => ({ name: group.name, tools: [...(group.tools ?? []), ...(group.prefixes ?? [])] })),
      matcherConfigured: next.matcher !== undefined,
      preloadEnabled: next.preload?.enabled === true,
    }
  }

  /**
   * Add tools to a session's warm set, LRU-bounded by `maxWarmTools`. Warm
   * tools are injected into the visible context on subsequent assemblies.
   * @param agent - the owning agent (warmth is per session).
   * @param names - tool names to warm.
   */
  warmTools(agent: Agent | undefined, names: readonly string[]): void {
    const session = agent?.session
    if (session === undefined || names.length === 0) return
    let set = this.warm.get(session.id)
    if (set === undefined) {
      set = new Map<string, number>()
      this.warm.set(session.id, set)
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
    if (agent !== undefined) {
      this.syncRestrictions(agent)
      for (const [scopeKey] of this.scopes) {
        if (agentOf(scopeKey)?.session.id === session.id) {
          this.syncRestrictions(scopeKey)
        }
      }
    }
  }

  /** The names of a session's warm tools, in warm order (oldest first). */
  warmNamesFor(agent: Agent | undefined): readonly string[] {
    if (agent === undefined) return []
    return [...(this.warm.get(agent.session.id) ?? new Map<string, number>()).keys()]
  }

  private eagerNamesSync(
    agent: Agent | undefined,
    _entries: readonly CatalogEntry[],
    runtime: RuntimeFileConfig,
    transport: readonly string[] = [],
  ): Set<string> {
    return new Set<string>([...this.config.core, ...(runtime.core ?? []), ...FORCED_EAGER, ...transport, ...this.warmNamesFor(agent)])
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
