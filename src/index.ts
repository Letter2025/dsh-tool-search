/**
 * dsh-tool-search: Hermes-style tool search & slimming for DeepSeek Harness.
 *
 * When the model-visible tool catalog is large, the plugin narrows each agent's
 * scope to three bridge tools (`tool_search` / `tool_describe` / `tool_call`)
 * plus its core and warm tools, and appends a tiered grouped manifest through
 * the `system-prompt/assemble` waterfall. Tool declarations belong to the
 * host's per-agent tool provider, so the narrowing is a scope restriction
 * rather than a replaced assembly table. Long-tail tools are discovered through
 * a configured rerank model and invoked by real name through `ctx.tools.execute`,
 * so approvals, guards, and session events all reference the underlying tool.
 * Core tools stay eager. Tool groups, the rerank matcher, and optional preload
 * live in a runtime config file (`~/.dsh/dsh-tool-search.json` or
 * `<workspace>/.dsh/dsh-tool-search.json`) that the bundled
 * `tool-slimmer-setup` skill writes after conversational setup.
 * @module dsh-tool-search
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RuntimeConfigStore, ToolSearchConfigSchema } from './config.ts'
import { ToolSearchEngine } from './engine.ts'
import { registerBridgeTools, BRIDGE_NAMES, type BridgeDeps } from './bridge.ts'
import { registerManagementTools, registerSetupSkill, MANAGEMENT_NAMES } from './setup.ts'
import { PTC_TRANSPORT_TOOL } from './ptc.ts'
import type { ToolSearchConfig } from './types.ts'

export const name = 'dsh-tool-search'
export const inject = ['tools', 'skills']

export const Config = ToolSearchConfigSchema

// `run_code` is a direct-call transport, never a deferred catalog entry the
// bridge may invoke by name.
const BLOCKED_FROM_BRIDGE = new Set<string>([...BRIDGE_NAMES, ...MANAGEMENT_NAMES, 'skill', PTC_TRANSPORT_TOOL])

/**
 * Apply the plugin: register the assemble waterfall transform, mount the
 * agent tool restrictions that hide deferred tools, the three bridge tools, the
 * setup/management tools, and the onboarding skill.
 * @param ctx - the plugin context.
 * @param config - validated static tuning from cordis.yml.
 * @returns the engine instance (usable by the runtime and tests).
 */
export function apply(ctx: Context, config: ToolSearchConfig): ToolSearchEngine {
  const store = new RuntimeConfigStore(message => ctx.logger.warn(message))
  const engine = new ToolSearchEngine(ctx, config, store)

  // Transform the settled assembly last so earlier listeners keep their turn;
  // a later-registered listener inside next() may still override this result.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const settled = await next()
    if (config.enabled === 'off') return settled
    return engine.assemble(settled, context.scope)
  })

  // Declarations come from the host's per-agent provider, so the surface is
  // narrowed on each agent's own scope and rebuilt whenever that scope's tools
  // or the plugin's warm set change.
  const mount = (agent: Agent): Promise<void> => engine.mountAgent(agent).catch((error: unknown) => {
    ctx.logger.warn(`dsh-tool-search: could not mount agent tools: ${error instanceof Error ? error.message : String(error)}`)
  })
  // `agent/created` is serial: returning the mount promise makes creation wait
  // for the restriction, so the first model step cannot observe the full list.
  ctx.on('agent/created', ({ agent }) => mount(agent).then(() => undefined), { global: true })
  ctx.on('agent/disposed', ({ agent }) => { engine.unmountAgent(agent) }, { global: true })
  // A restriction lives on the Agent's scope, not on this plugin's: yield the
  // engine's cleanup so an unload cannot leave every Agent narrowed.
  ctx.effect(() => () => { engine.dispose() })
  ctx.on('tools/change', () => {
    // Per-agent registries add tools without emitting this event, but a global
    // registration that races an in-flight refresh is absorbed synchronously
    // before another turn can assemble against a stale snapshot.
    engine.absorbLateTools()
    void engine.refreshAgents().catch(() => undefined)
  })

  const deps: BridgeDeps = {
    search: (query, limit, agent) => engine.search(query, limit, agent),
    describe: (name, agent) => engine.describe(name, agent),
    warm: async (names, agent, mode) => {
      engine.warmTools(agent, names, mode)
      await engine.syncWarm(agent)
    },
    canCall: (name, agent) => {
      if (BLOCKED_FROM_BRIDGE.has(name)) return false
      return engine.knowsTool(name, agent)
    },
    ptc: agent => engine.isPtcAgent(agent),
    expose: (agent, run) => engine.withDeferredVisible(agent, run),
  }
  registerBridgeTools(ctx, deps)
  registerManagementTools(ctx, engine)
  registerSetupSkill(ctx)
  return engine
}
