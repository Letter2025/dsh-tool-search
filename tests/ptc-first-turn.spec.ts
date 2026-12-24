import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-working-directory'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../src/index.ts'
import { MANIFEST_CONTEXT } from '../src/disclosure.ts'
import type { ToolSearchConfig } from '../src/types.ts'
import type { ToolSearchEngine } from '../src/engine.ts'

const realDshHome = process.env.DSH_HOME
let home: string

function baseConfig(overrides: Partial<ToolSearchConfig> = {}): ToolSearchConfig {
  return {
    enabled: 'auto',
    thresholdPct: 50,
    listingMaxTokens: 100000,
    contextWindow: 128000,
    searchDefaultLimit: 5,
    maxSearchLimit: 20,
    minCatalogSize: 2,
    configScope: 'user',
    core: ['todo_write'],
    matcherTimeoutMs: 5000,
    maxWarmTools: 8,
    ...overrides,
  }
}

/**
 * Minimal PTC runtime: each program is whatever `behavior` does with the
 * host-provided bindings, so a test can drive `run_code` without a real worker.
 */
class FakeRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  behavior: (request: PtcRunRequest) => Promise<PtcRunResult> = () => Promise.resolve({ output: [] })

  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
  }

  run(spec: PtcRunSpec): Promise<PtcRunResult> {
    return this.behavior(spec)
  }
}

interface PtcHost {
  readonly ctx: Context
  readonly engine: ToolSearchEngine
  readonly runtime: FakeRuntime
  readonly scope: Scope
  readonly agent: Agent
  readonly registry: PtcToolRegistry
  readonly sdk: (assembly: { sections: readonly { name: string; text: string }[] }) => string
  readonly manifest: (assembly: { contexts: readonly { name: string; text: string }[] }) => string | undefined
  readonly dispose: () => void
}

const echoAlpha = defineTool({
  name: 'echo_alpha',
  description: 'alpha echo tool: echoes the provided text back',
  parameters: { text: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
  async execute(args: unknown) {
    return (args as { text?: string }).text ?? ''
  },
})

const echoBeta = defineTool({
  name: 'echo_beta',
  description: 'beta echo tool: echoes the provided text back',
  parameters: { text: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
  async execute(args: unknown) {
    return (args as { text?: string }).text ?? ''
  },
})

/**
 * Directory collaborator for structural agents, matching
 * `@deepseek-ai/dsh-agent-loop-testkit`'s fixture: every Session resolves to
 * its recorded header directory or the deployment default, without I/O.
 */
function provideWorkingDirectory(ctx: Context): void {
  const defaultDirectory = process.cwd()
  const get = (session: { header: { cwd?: string } }): string => session.header.cwd ?? defaultDirectory
  ctx.provide('workingDirectory', {
    defaultDirectory,
    get,
    ensure: (agent: Agent): Promise<string> => Promise.resolve(get(agent.session)),
    host: (): undefined => undefined,
  })
}

/**
 * Build the host the report describes: one global native root plus a strict
 * PTC root mounted the way `@deepseek-ai/dsh-tool-agent-presentation` mounts
 * it, a scoped agent context carrying the installed restriction, and the
 * plugin under test mounted on the root context.
 */
async function ptcHost(cfg: ToolSearchConfig = baseConfig()): Promise<PtcHost> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  provideWorkingDirectory(ctx)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(SkillRegistry)
  let engine: ToolSearchEngine | undefined
  await ctx.plugin(Object.assign(
    (plugin: Context) => {
      engine = apply(plugin, cfg)
    },
    { inject: ['tools', 'skills'] },
  ))
  if (engine === undefined) throw new Error('dsh-tool-search did not apply')

  ctx.tools.register(echoAlpha)
  ctx.tools.register(echoBeta)
  await ctx.plugin(FakeRuntime)
  const runtime = ctx.ptcRuntime as FakeRuntime

  const presetKey = { preset: 'strict-ptc' }
  let presetScope!: Scope
  await ctx.plugin(Object.assign(
    (inner: Context) => {
      presetScope = createScope(inner, presetKey)
    },
    { inject: ['tools', 'systemPrompt'] },
  ))
  const registry = new PtcToolRegistry(presetScope.ctx, { name: RUN_CODE_NAME })
  registry.mountRoot()

  const sessionId = SessionId('ptc-first-turn')
  const agent = {
    id: sessionId,
    session: { header: { id: sessionId }, id: sessionId, append: () => undefined },
  } as unknown as Agent
  let scope!: Scope
  // The preset's standing scope owns the PTC root; the Agent scope hangs under
  // it, so ctx.tools for the Agent selects the PTC root while the Agent's own
  // scope still carries the restriction the plugin installs.
  await ctx.plugin(Object.assign(
    (inner: Context) => {
      scope = createScope(inner, agent, { parent: presetKey })
    },
    { inject: ['tools', 'systemPrompt'] },
  ))
  ;(agent as { ctx: Context }).ctx = scope.ctx
  await engine.mountAgent(agent)

  const sdk = (assembly: { sections: readonly { name: string; text: string }[] }): string =>
    assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
  const manifest = (assembly: { contexts: readonly { name: string; text: string }[] }): string | undefined =>
    assembly.contexts.find(context => context.name === MANIFEST_CONTEXT)?.text

  return {
    ctx,
    engine,
    runtime,
    scope,
    agent,
    registry,
    sdk,
    manifest,
    dispose: () => { engine!.dispose() },
  }
}

function plain(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'value' in value) return (value as { value: unknown }).value
  return value
}

function outputText(result: { content?: readonly unknown[] }): string {
  const parts = result.content ?? []
  return parts
    .filter((part): part is { type: 'text'; text: string } =>
      part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text')
    .map(part => part.text)
    .join('')
}

async function runCode(
  host: PtcHost,
  callId: string,
  step: ToolStep,
): Promise<{ isError?: boolean; content?: readonly unknown[]; error?: unknown }> {
  const batch = await host.ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId as never, name: RUN_CODE_NAME, arguments: JSON.stringify({ code: 'program', description: 'test program' }) }],
    signal: new AbortController().signal,
    agent: host.agent,
    toolStep: step,
  })
  return batch.results[0]!.result as { isError?: boolean; content?: readonly unknown[]; error?: unknown }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-tool-search-ptc-first-turn-'))
  process.env.DSH_HOME = home
})

afterEach(async () => {
  if (realDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realDshHome
  await rm(home, { recursive: true, force: true })
})

describe('strict PTC first turn', () => {
  it('assembles the first turn of a fresh strict PTC agent with run_code still callable', async () => {
    const host = await ptcHost()
    try {
      const step = ToolStep.capture(host.scope.ctx.tools, host.agent)
      expect(step.declarations.map(entry => entry.name)).toEqual([RUN_CODE_NAME])

      const assembly = await host.ctx.systemPrompt.assemble({ scope: host.agent, toolStep: step })

      // The transport stays in the model-visible table; the catalog lives in
      // the SDK section and the manifest, never as a restriction target.
      expect(assembly.tools.map(tool => tool.name)).toEqual([RUN_CODE_NAME])
      const sdk1 = host.sdk(assembly)
      expect(sdk1).toMatch(/^\s*tools\.tool_search:/m)
      expect(sdk1).not.toMatch(/^\s*tools\.run_code:/m)
      expect(sdk1).not.toMatch(/^\s*tools\.echo_alpha:/m)
      expect(sdk1).not.toMatch(/^\s*tools\.echo_beta:/m)
      const manifest = host.manifest(assembly) ?? ''
      expect(manifest).toContain('echo_alpha')
      expect(manifest).toContain('echo_beta')
      expect(manifest).not.toMatch(/^-\s+run_code\b/m)

      // Both fake tools are deferred: the scope's live view hides them after
      // the assembly installs the restriction.
      const live = host.registry.bindings(host.agent).map(binding => binding.name)
      expect(live).toContain('tool_search')
      expect(live).not.toContain('echo_alpha')
      expect(live).not.toContain('echo_beta')
      expect(live).not.toContain('run_code')
    } finally {
      host.dispose()
    }
  })

  it('defers both fake tools on turn 1 and reveals only the searched one on turn 2', async () => {
    const host = await ptcHost()
    try {
      const step1 = ToolStep.capture(host.scope.ctx.tools, host.agent)
      const assembly1 = await host.ctx.systemPrompt.assemble({ scope: host.agent, toolStep: step1 })
      expect(host.sdk(assembly1)).not.toMatch(/^\s*tools\.echo_alpha:/m)
      expect(host.sdk(assembly1)).not.toMatch(/^\s*tools\.echo_beta:/m)
      expect(host.manifest(assembly1) ?? '').toContain('echo_alpha')
      expect(host.manifest(assembly1) ?? '').toContain('echo_beta')

      // Turn 1: a program calls the eager bridge tool_search; both fake tools
      // must be absent from the program's bindings.
      let turn1Keys: string[] = []
      host.runtime.behavior = async (request) => {
        const functions = request.bindings[0]!.functions
        turn1Keys = Object.keys(functions)
        const found = await functions.tool_search!({ query: 'alpha' })
        return { output: [{ type: 'text', text: JSON.stringify({ keys: turn1Keys, found: plain(found) }) }] }
      }
      const turn1 = await runCode(host, 'call-1', step1)
      expect(turn1.isError, JSON.stringify(turn1.error ?? outputText(turn1))).toBe(false)
      expect(turn1Keys).toContain('tool_search')
      expect(outputText(turn1)).toContain('echo_alpha')
      // The host pins a step's program bindings when it renders `tools:sdk`,
      // before the waterfall can restrict the scope, so turn 1's function
      // table still carries both native names. What the model can discover on
      // turn 1 is the slimmed SDK section and the manifest asserted above; the
      // restriction governs which names the next step renders and binds.
      const liveAfterTurn1 = host.registry.bindings(host.agent).map(binding => binding.name)
      expect(liveAfterTurn1).toContain('echo_alpha')
      expect(liveAfterTurn1).not.toContain('echo_beta')

      // Turn 2: the warmed tool is declared and bound; the other stays hidden.
      const step2 = ToolStep.capture(host.scope.ctx.tools, host.agent)
      const assembly2 = await host.ctx.systemPrompt.assemble({ scope: host.agent, toolStep: step2 })
      const sdk2 = host.sdk(assembly2)
      expect(sdk2).toMatch(/^\s*tools\.echo_alpha:/m)
      expect(sdk2).not.toMatch(/^\s*tools\.echo_beta:/m)
      expect(host.manifest(assembly2) ?? '').toContain('echo_beta')
      expect(host.manifest(assembly2) ?? '').not.toContain('echo_alpha')
      expect(assembly2.tools.map(tool => tool.name)).toEqual([RUN_CODE_NAME])

      const bindings2 = host.registry.bindings(host.agent, step2).map(binding => binding.name)
      expect(bindings2).toContain('echo_alpha')
      expect(bindings2).not.toContain('echo_beta')

      let turn2Keys: string[] = []
      host.runtime.behavior = async (request) => {
        const functions = request.bindings[0]!.functions
        turn2Keys = Object.keys(functions)
        const called = await functions.echo_alpha!({ text: 'hello' })
        return { output: [{ type: 'text', text: JSON.stringify({ keys: turn2Keys, called: plain(called) }) }] }
      }
      const turn2 = await runCode(host, 'call-2', step2)
      expect(turn2.isError, JSON.stringify(turn2.error ?? outputText(turn2))).toBe(false)
      expect(turn2Keys).toContain('echo_alpha')
      expect(turn2Keys).not.toContain('echo_beta')
      expect(outputText(turn2)).toContain('hello')
    } finally {
      host.dispose()
    }
  })
})
