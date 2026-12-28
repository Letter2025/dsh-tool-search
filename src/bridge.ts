import type { Context } from '@deepseek-ai/cordis'
// dsh-llm 0.1.2 renamed the call-id brand `CallId` -> `ToolCallId`.
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  defineTool,
  type ToolBatchInput,
  type ToolBatchResult,
  type ToolExecutionFailure,
  type ToolExecutionResult,
  type ToolExecutionSuccess,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type { SearchOutcome, WarmMode } from './types.ts'

/** The three bridge tool names; always eager and never callable through `tool_call`. */
export const BRIDGE_NAMES = ['tool_search', 'tool_describe', 'tool_call'] as const

/** Services the bridge tools need; implemented by the engine. */
export interface BridgeDeps {
  /** Search over the deferred catalog (rerank with keyword fallback). */
  search(query: string, limit: number | undefined, agent: ToolRunContext['agent']): Promise<SearchOutcome>
  /** Full schema of one catalog tool, or undefined when unknown. */
  describe(name: string, agent: ToolRunContext['agent']): { name: string; description: string; parameters?: unknown; declaration?: string } | undefined
  /** Whether a name may be executed through the bridge (registered, not a bridge/management tool). */
  canCall(name: string, agent: ToolRunContext['agent']): boolean
  /**
   * Whether this agent's scope is strict `ptc`, where tools are program
   * bindings: `ctx.tools.execute` cannot dispatch them by name, so the bridge
   * hands the declaration back instead.
   */
  ptc(agent: ToolRunContext['agent']): boolean
  /** Inject tools into the session's visible set for subsequent turns. */
  warm(names: readonly string[], agent: ToolRunContext['agent'], mode?: WarmMode): void | Promise<void>
  /**
   * Run a dispatch with the agent's deferred-tool restriction lifted, so a tool
   * the model can no longer call directly stays reachable through `tool_call`.
   */
  expose<T>(agent: ToolRunContext['agent'], run: () => Promise<T>): Promise<T>
}

type Content = ToolExecutionFailure['content']
type Meta = Exclude<ToolExecutionSuccess['meta'], undefined>

function textRender(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** The JSON envelope `tool_call` hands the model; it mirrors the real result. */
interface BridgeEnvelope {
  readonly content?: Content
  readonly meta?: Meta
}

function parseEnvelope(value: unknown): BridgeEnvelope {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed === null || typeof parsed !== 'object') return {}
    return parsed as BridgeEnvelope
  } catch {
    // A non-envelope value cannot happen through `tool_call`; render it as
    // plain text instead of hiding the result.
    return {}
  }
}

/** Project the nested result's model-facing content onto the bridge result. */
function bridgeRender(args: unknown, value: unknown): Content {
  return parseEnvelope(value).content ?? textRender(args, value)
}

/** Carry the nested result's replayable presentation metadata. */
function bridgeMeta(_args: unknown, value: unknown): Meta {
  return parseEnvelope(value).meta ?? null
}

/**
 * The one model-ordered result this bridge's single-call batch produced.
 * @param batch - the batch the dispatch returned.
 * @param callId - the id this bridge assigned to its call.
 * @returns that call's outcome, or undefined when the batch omitted it.
 */
function outcomeOf(batch: ToolBatchResult, callId: ReturnType<typeof ToolCallId>): ToolExecutionResult | undefined {
  return batch.results.find(candidate => candidate.callId === callId)?.result
}

/**
 * Register the three Hermes-style bridge tools. `tool_search` and
 * `tool_describe` return a JSON string; `tool_call` returns a JSON envelope
 * that mirrors the nested result's content and presentation metadata, while a
 * failed nested call is replaced by the real failure result at the
 * `tools/execute` step so the model sees the underlying error rather than a
 * successful wrapper.
 * @param ctx - the plugin context.
 * @param deps - engine-backed search/describe/dispatch services.
 * @returns the combined disposer for all three registrations.
 */
export function registerBridgeTools(ctx: Context, deps: BridgeDeps): () => void {
  // A failed nested dispatch is returned to the bridge as a ToolBatchResult,
  // but the outer call must itself fail so the model sees the real error and
  // retry/abort policies can act on it. `tools/execute` runs around the
  // bridge's own dispatch, keyed by the outer execution token.
  const failures = new Map<symbol, ToolExecutionFailure>()
  const observeFailure = ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'tool_call') return next()
    try {
      const result = await next()
      return result.isError ? result : failures.get(exec.token) ?? result
    } finally {
      failures.delete(exec.token)
    }
  })
  const disposers = [
    ctx.tools.register(defineTool({
      name: 'tool_search',
      description: 'Search the deferred tool catalog (tools hidden to save tokens) and return ranked matches. Matches fill free warm slots in the visible context for later turns without evicting tools already warm. Ranking uses the configured rerank matcher with a keyword fallback.',
      parameters: {
        query: { type: 'string', required: true },
        limit: { type: 'integer' },
      },
      output: { schema: { type: 'string' }, render: textRender },
      async execute(args: unknown, exec: ToolRunContext): Promise<string> {
        const { query, limit } = args as { query: string; limit?: number }
        try {
          const outcome = await deps.search(query, limit, exec.agent)
          await deps.warm(outcome.matches.map(match => match.name), exec.agent, 'fill')
          const payload: Record<string, unknown> = { matches: outcome.matches, mode: outcome.mode }
          if (outcome.hint !== undefined) payload.hint = outcome.hint
          return JSON.stringify(payload)
        } catch (error) {
          return JSON.stringify({ error: errorMessage(error) })
        }
      },
    })),
    ctx.tools.register(defineTool({
      name: 'tool_describe',
      description: 'Load the full schema (parameters and description) of one deferred tool by name. The tool becomes visible in the context for later turns.',
      parameters: {
        name: { type: 'string', required: true },
      },
      output: { schema: { type: 'string' }, render: textRender },
      async execute(args: unknown, exec: ToolRunContext): Promise<string> {
        const { name } = args as { name: string }
        const schema = deps.describe(name, exec.agent)
        if (schema === undefined) return JSON.stringify({ error: `unknown tool "${name}"` })
        await deps.warm([name], exec.agent)
        return JSON.stringify(schema)
      },
    })),
    ctx.tools.register(defineTool({
      name: 'tool_call',
      description: 'Invoke a deferred tool by name with its arguments. The call runs as the real tool: approvals, guards, and events use the real tool name. The tool becomes visible in the context for later turns.',
      parameters: {
        name: { type: 'string', required: true },
        arguments: { type: 'object', additionalProperties: true },
      },
      output: { schema: { type: 'string' }, render: bridgeRender, presentationMeta: bridgeMeta },
      async execute(args: unknown, exec: ToolRunContext): Promise<string> {
        const { name, arguments: toolArgs } = args as { name: string; arguments?: Record<string, unknown> }
        if (deps.ptc(exec.agent)) {
          // A PTC root exposes only its `run_code` entry; program bindings are
          // not entries, so a raw batch call for one fails as UNKNOWN_TOOL.
          throw new Error('tool_call is not available in PTC mode: call tool_describe("' + name + '") and then invoke await tools.' + name + '({ ... }) from a later program turn')
        }
        if (!deps.canCall(name, exec.agent)) {
          throw new Error(`tool "${name}" is not callable through tool_call`)
        }
        try {
          const callId = ToolCallId(`${String(exec.callId)}:tool:${name}`)
          const toolArguments = toolArgs ?? {}
          // `ctx.tools.execute` runs a batch of raw model calls. No `toolStep`
          // is passed: the dispatched tool is deferred in the model step's
          // declarations, so naming that step would fail as UNKNOWN_TOOL.
          const input: ToolBatchInput = {
            calls: [{ type: 'tool-call' as const, id: callId, name, arguments: JSON.stringify(toolArguments) }],
            signal: exec.signal,
            maxParallelToolCalls: 1,
            ...exec.agent !== undefined ? { agent: exec.agent } : {},
          }
          const executed = await deps.expose(exec.agent, () => ctx.tools.execute(input))
          const result = outcomeOf(executed, callId)
          if (result === undefined) throw new Error('tool call returned no result')
          await deps.warm([name], exec.agent)
          if (result.isError) {
            failures.set(exec.token, result)
            return JSON.stringify({
              ok: false,
              error: result.error.message,
              content: result.content,
              meta: result.meta ?? null,
            })
          }
          for (const context of result.additionalContexts ?? []) exec.deferContext(context)
          if (result.concludesTurn) exec.concludeTurn()
          return JSON.stringify({
            ok: true,
            value: result.value,
            content: result.content,
            meta: result.meta ?? null,
          })
        } catch (error) {
          throw new Error(errorMessage(error))
        }
      },
    })),
  ]
  return () => {
    observeFailure()
    for (const dispose of disposers) dispose()
  }
}
