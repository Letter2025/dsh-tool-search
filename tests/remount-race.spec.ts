import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../src/index.ts'
import { RuntimeConfigStore } from '../src/config.ts'
import { MANIFEST_CONTEXT } from '../src/disclosure.ts'
import type { ToolSearchConfig } from '../src/types.ts'
import type { ToolSearchEngine } from '../src/engine.ts'

const realDshHome = process.env.DSH_HOME
let home: string

function baseConfig(overrides: Partial<ToolSearchConfig> = {}): ToolSearchConfig {
  return {
    enabled: 'on',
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

const FILLERS = Array.from({ length: 12 }, (_, index) => `filler_${String(index + 1).padStart(2, '0')}`)
const EXTRA_FILLERS = Array.from({ length: 12 }, (_, index) => `filler_${String(index + 21).padStart(2, '0')}`)

const echoTool = defineTool({
  name: 'echo_test',
  description: 'echo text back',
  parameters: { text: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
  async execute(args: unknown) {
    return (args as { text?: string }).text ?? ''
  },
})

function filler(index: number) {
  return defineTool({
    name: `filler_${String(index).padStart(2, '0')}`,
    description: `filler tool number ${index} with a description long enough to matter`,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      return 'ok'
    },
  })
}

interface NativeHost {
  readonly ctx: Context
  readonly engine: ToolSearchEngine
  readonly agent: Agent
  readonly scope: Scope
  readonly dispose: () => void
  /** The names the agent's own scope currently resolves through `ctx.tools`. */
  readonly visible: () => string[]
  /** The full catalog rows the engine keeps for the agent. */
  readonly catalog: () => readonly string[]
  readonly manifest: (assembly: { contexts: readonly { name: string; text: string }[] }) => string
}

/**
 * Build a native host with a real tool registry and an agent scope whose
 * restriction actually filters `ctx.tools.getAll(agent)`, like a running
 * session rather than the fake recording agents in `engine.spec.ts`.
 */
async function nativeHost(cfg: ToolSearchConfig = baseConfig()): Promise<NativeHost> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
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

  ctx.tools.register(echoTool)
  for (let index = 1; index <= 12; index += 1) ctx.tools.register(filler(index))

  const presetKey = { preset: 'native-race' }
  await ctx.plugin(Object.assign(
    (inner: Context) => {
      createScope(inner, presetKey)
    },
    { inject: ['tools', 'systemPrompt'] },
  ))
  const sessionId = SessionId('remount-race')
  const agent = {
    id: sessionId,
    session: { header: { id: sessionId }, id: sessionId, append: () => undefined },
  } as unknown as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign(
    (inner: Context) => {
      scope = createScope(inner, agent, { parent: presetKey })
    },
    { inject: ['tools', 'systemPrompt'] },
  ))
  ;(agent as unknown as { ctx: Context }).ctx = scope.ctx
  await engine.mountAgent(agent)

  const visible = (): string[] => ctx.tools.getAll(agent).map(tool => tool.name)
  const catalog = (): string[] =>
    [echoTool.name, ...FILLERS, ...EXTRA_FILLERS, 'filler_33'].filter(name => engine!.knowsTool(name, agent))
  const manifest = (assembly: { contexts: readonly { name: string; text: string }[] }): string =>
    assembly.contexts.find(context => context.name === MANIFEST_CONTEXT)?.text ?? ''

  return { ctx, engine, agent, scope, dispose: () => { engine!.dispose() }, visible, catalog, manifest }
}

/** Wait until `predicate` holds, letting queued lanes and timers drain. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-tool-search-remount-race-'))
  process.env.DSH_HOME = home
})

afterEach(async () => {
  if (realDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realDshHome
  await rm(home, { recursive: true, force: true })
})

describe('remount race (issue #15)', () => {
  it('keeps the restriction installed while a refresh awaits config and while an assembly overlaps it', async () => {
    const host = await nativeHost()
    try {
      const baseline = host.visible()
      expect(baseline).not.toContain('filler_01')
      expect(baseline).not.toContain('filler_12')
      expect(host.catalog()).toEqual(expect.arrayContaining([echoTool.name, ...FILLERS]))

      const realResolve = RuntimeConfigStore.prototype.resolve
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let delayed = false
      const spy = vi.spyOn(RuntimeConfigStore.prototype, 'resolve').mockImplementation(async function (
        this: RuntimeConfigStore,
        ...args: Parameters<RuntimeConfigStore['resolve']>
      ) {
        if (!delayed) {
          delayed = true
          await gate
        }
        return realResolve.apply(this, args)
      })
      try {
        const refresh = host.engine.refreshAgents()
        await waitFor(() => delayed)
        // The old engine cleared the restriction before awaiting `resolve`, so a
        // concurrent reader saw the full catalog here.
        expect(host.visible()).toEqual(baseline)
        const assembling = host.ctx.systemPrompt.assemble({ scope: host.agent })
        const refreshAgain = host.engine.refreshAgents()
        release()
        const [assembly] = await Promise.all([assembling, refresh, refreshAgain])
        expect(host.visible()).toEqual(baseline)
        expect(host.catalog()).toEqual(expect.arrayContaining([echoTool.name, ...FILLERS]))
        const manifest = host.manifest(assembly)
        expect(manifest).toContain('filler_01')
        expect(manifest).toContain('filler_12')
      } finally {
        spy.mockRestore()
      }
    } finally {
      host.dispose()
    }
  })

  it('never restores the full catalog or drops the restriction under a tools/change burst', async () => {
    const host = await nativeHost()
    try {
      const baseline = host.visible()
      const pending: Promise<unknown>[] = []
      for (let index = 0; index < 25; index += 1) {
        host.ctx.emit('tools/change')
        if (index % 5 === 0) {
          pending.push(host.engine.assemble({ sections: [], contexts: [], variables: {} }, host.agent))
        }
        if (index % 3 === 0) pending.push(host.engine.refreshAgents())
      }
      await Promise.all(pending)
      await host.engine.refreshAgents()
      expect(host.visible()).toEqual(baseline)
      expect(host.catalog()).toEqual(expect.arrayContaining([echoTool.name, ...FILLERS]))
      const assembly = await host.ctx.systemPrompt.assemble({ scope: host.agent })
      const manifest = host.manifest(assembly)
      for (let index = 1; index <= 12; index += 1) {
        expect(manifest).toContain(`filler_${String(index).padStart(2, '0')}`)
      }
    } finally {
      host.dispose()
    }
  })

  it('keeps deferred tools visible throughout a dispatch and restores the restriction afterwards', async () => {
    const host = await nativeHost()
    try {
      const baseline = host.visible()
      const seen = await host.engine.withDeferredVisible(host.agent, async () => {
        const during = host.visible()
        await host.engine.refreshAgents()
        const afterRefresh = host.visible()
        return { during, afterRefresh }
      })
      expect(seen.during).toContain('filler_01')
      expect(seen.afterRefresh).toContain('filler_01')
      expect(host.visible()).toEqual(baseline)
    } finally {
      host.dispose()
    }
  })

  it('restores the restriction when the directory changes during a deferred dispatch', async () => {
    const host = await nativeHost()
    try {
      const baseline = host.visible()
      let visibleDuringDispatch = false
      await host.engine.withDeferredVisible(host.agent, async () => {
        host.ctx.tools.register(filler(33))
        host.ctx.emit('tools/change')
        await host.engine.refreshAgents()
        visibleDuringDispatch = host.visible().includes('filler_33')
      })
      expect(visibleDuringDispatch).toBe(true)
      expect(host.visible()).toEqual(baseline)
      expect(host.catalog()).toContain('filler_33')
      expect(host.catalog()).toContain('filler_01')
    } finally {
      host.dispose()
    }
  })

  it('drops unregistered tools and adds new ones across remounts without shrinking the snapshot', async () => {
    const host = await nativeHost()
    try {
      const baseline = host.visible()
      const disposers = new Map<string, () => void>()
      for (let index = 21; index <= 32; index += 1) {
        const name = `filler_${String(index).padStart(2, '0')}`
        disposers.set(name, host.ctx.tools.register(filler(index)))
      }
      await host.engine.refreshAgents()
      expect(host.catalog()).toEqual(expect.arrayContaining([...disposers.keys()]))
      expect(host.visible()).toEqual(baseline)

      disposers.get('filler_21')?.()
      await host.engine.refreshAgents()
      expect(host.catalog()).not.toContain('filler_21')
      expect(host.catalog()).toEqual(expect.arrayContaining([echoTool.name, 'filler_01', 'filler_22']))
      expect(host.visible()).toEqual(baseline)
    } finally {
      host.dispose()
    }
  })
})
