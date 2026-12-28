import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, rm, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../src/index.ts'
import { RUNTIME_FILE, userConfigPath } from '../src/config.ts'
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

async function harness(cfg: ToolSearchConfig = baseConfig()) {
  const ctx = new Context()
  // Mount order matters: each plugin below injects the one above it.
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(SkillRegistry)
  // dsh 0.3.0 gates service access behind `inject`, so the plugin is mounted as
  // an injected plugin rather than called as a bare `apply(ctx, cfg)`.
  let engine: ToolSearchEngine | undefined
  await ctx.plugin(Object.assign(
    (plugin: Context) => {
      engine = apply(plugin, cfg)
    },
    { inject: ['tools', 'skills'] },
  ))
  if (engine === undefined) throw new Error('dsh-tool-search did not apply')
  return { ctx, engine }
}

const echoTool = defineTool({
  name: 'echo_test',
  description: 'echo text back',
  parameters: { text: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
  async execute(args: unknown) {
    return (args as { text?: string }).text ?? ''
  },
})

const richTool = defineTool({
  name: 'rich_tool',
  description: 'returns content, metadata, a deferred context, and a conclusion',
  parameters: {},
  output: {
    schema: { type: 'string' },
    render: (_a, v) => [{ type: 'text', text: `rendered:${String(v)}` }],
    presentationMeta: (_a, v) => ({ badge: String(v) }),
  },
  async execute(_args: unknown, exec) {
    exec.deferContext(createUserMessage({ content: [{ type: 'text', text: 'deferred note' }], source: { kind: 'user' } }))
    exec.concludeTurn()
    return 'rich'
  },
})

const failingTool = defineTool({
  name: 'explode_test',
  description: 'always throws',
  parameters: {},
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
  async execute() {
    throw new Error('inner boom')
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

/** The generator quotes a member name that is not a TypeScript identifier. */
function memberKey(name: string): string {
  const quote = String.fromCharCode(34)
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : quote + name + quote
}

/** A generated PTC section declaring `names` in both interface maps. */
function ptcSdkText(names: readonly string[]): string {
  const args = names.flatMap(name => ['  /** ' + name + ' tool. */', '  ' + memberKey(name) + ': {', '    input?: string;', '  } & Record<string, JsonValue>;'])
  const output = names.flatMap(name => ['  /** ' + name + ' tool. */', '  ' + memberKey(name) + ': {', '    value?: string;', '  } & Record<string, JsonValue>;'])
  return [
    'Program-only SDK bindings:',
    '',
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
    '',
    'interface ToolArgsMap {',
    ...args,
    '}',
    '',
    'interface ToolOutputMap {',
    ...output,
    '}',
    '',
    'type ToolName = keyof ToolOutputMap',
  ].join('\n')
}

function registerCatalog(ctx: Context, count = 10) {
  ctx.tools.register(echoTool)
  for (let i = 1; i <= count; i += 1) ctx.tools.register(filler(i))
}

function callSignal() {
  return new AbortController().signal
}

function fakeAgent(id = 'warm-session', cwd?: string): Agent {
  return {
    session: {
      header: { id: SessionId(id), ...cwd !== undefined ? { cwd } : {} },
      id: SessionId(id),
    },
  } as unknown as Agent
}

/** Restrictions a fake agent was asked to install, plus how often they were lifted. */
interface MountLog {
  readonly denies: string[][]
  lifts: number
}

/** A fake agent that records the tool restrictions the engine installs on it. */
function mountableAgent(id = 'mounted-session', onRestrict?: () => void): { agent: Agent; log: MountLog } {
  const log: MountLog = { denies: [], lifts: 0 }
  const agent = {
    session: { header: { id: SessionId(id) }, id: SessionId(id) },
    ctx: {
      tools: {
        restrict: (filter: { deny?: readonly string[] }) => {
          log.denies.push([...(filter.deny ?? [])])
          onRestrict?.()
          return () => {
            log.lifts += 1
          }
        },
      },
    },
  } as unknown as Agent
  return { agent, log }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-tool-search-engine-'))
  process.env.DSH_HOME = home
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (realDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realDshHome
  await rm(home, { recursive: true, force: true })
})

describe('plugin assembly transform', () => {
  it('leaves native tool schemas to the host-owned tool provider', async () => {
    const { ctx } = await harness()
    registerCatalog(ctx)
    const expected = ctx.tools.getAll().map(tool => tool.name)
    const assembly = await ctx.systemPrompt.assemble()
    const names = assembly.tools.map(tool => tool.name)
    expect(names).toEqual(expect.arrayContaining(expected))
    expect(names).toContain('tool_search')
    expect(names).toContain('tool_slimmer_catalog')
    expect(names).toContain('echo_test')
    expect(assembly.contexts.find(context => context.name === MANIFEST_CONTEXT)).toBeUndefined()
  })

  it('leaves a small catalog untouched under auto', async () => {
    const { ctx } = await harness(baseConfig({ minCatalogSize: 100 }))
    ctx.tools.register(echoTool)
    const assembly = await ctx.systemPrompt.assemble()
    expect((assembly.tools ?? []).map(tool => tool.name)).toContain('echo_test')
    expect(assembly.contexts.find(context => context.name === MANIFEST_CONTEXT)).toBeUndefined()
  })

  it('stays untouched when disabled', async () => {
    const { ctx } = await harness(baseConfig({ enabled: 'off' }))
    registerCatalog(ctx)
    const assembly = await ctx.systemPrompt.assemble()
    expect((assembly.tools ?? []).map(tool => tool.name)).toContain('echo_test')
  })

  it('keeps the strict PTC tool table but slims its SDK declarations', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'echo_test', 'filler_01']
    const assembly = {
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly', order: 1 },
        { name: 'tools:sdk', text: ptcSdkText(declared), order: 2 },
      ],
      contexts: [],
      tools: [{ name: 'run_code', description: 'execute a program', parameters: { type: 'object', properties: {} } }],
      variables: {},
    }
    const result = await engine.assemble(assembly, undefined)
    // The collapse still owns the table: the transport survives untouched.
    expect(result.tools).toBe(assembly.tools)
    const sdk = result.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    expect(sdk).toContain('tool_search')
    expect(sdk).not.toContain('filler_01')
    expect(sdk).not.toContain('echo_test')
    // Only member blocks move; the generated trailer stays.
    expect(sdk).toContain('type ToolName = keyof ToolOutputMap')
    // A scope without the bridge in its table still receives the catalog.
    const manifest = result.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain('filler_01')
    expect(manifest?.text).toContain('run_code')
  })

  it('slims the declarations of a presentation-only strict PTC scope', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent } = mountableAgent()
    await engine.mountAgent(agent)
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'echo_test', 'filler_01']
    const presentation = {
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(declared) },
      ],
      contexts: [],
      variables: {},
    }
    const result = await engine.assemble(presentation as unknown as Parameters<typeof engine.assemble>[0], agent)
    const sdk = result.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    expect(sdk).toContain('tool_search')
    expect(sdk).not.toContain('filler_01')
    const manifest = result.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain('filler_01')
  })

  it('captures a strict PTC catalog from the SDK section when the registry hides the bindings', async () => {
    const { engine } = await harness(baseConfig({ enabled: 'on' }))
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    // DSH 0.3 PTC roots answer ctx.tools with run_code alone: these names exist
    // only in the generated section, exactly as they do on a real PTC scope.
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'mcp__demo__alpha', 'mcp__demo__beta']
    const presentation = {
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(declared) },
      ],
      contexts: [],
      variables: {},
    }
    const result = await engine.assemble(presentation as unknown as Parameters<typeof engine.assemble>[0], agent)
    const sdk = result.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    expect(sdk).toContain('tool_search')
    expect(sdk).not.toContain('mcp__demo__alpha')
    expect(sdk).not.toContain('mcp__demo__beta')
    expect(sdk).toContain('type ToolName = keyof ToolOutputMap')
    const manifest = result.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain('mcp__demo__alpha')
    expect(log.denies.at(-1)).toEqual(expect.arrayContaining(['mcp__demo__alpha', 'mcp__demo__beta']))
    expect(engine.isPtcAgent(agent)).toBe(true)
  })

  it('keeps the captured PTC catalog across assemblies without churning the restriction', async () => {
    const { engine } = await harness(baseConfig({ enabled: 'on' }))
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'mcp__demo__alpha']
    const presentation = {
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(declared) },
      ],
      contexts: [],
      variables: {},
    }
    const first = await engine.assemble(presentation as unknown as Parameters<typeof engine.assemble>[0], agent)
    // The second step renders without the deferred declaration; the captured
    // catalog must keep the manifest stable and the restriction untouched.
    const second = await engine.assemble(first as unknown as Parameters<typeof engine.assemble>[0], agent)
    const manifest = second.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain('mcp__demo__alpha')
    expect(log.denies.length).toBe(1)
  })

  it('lifts every mounted restriction when the engine is disposed', async () => {
    const { engine } = await harness(baseConfig({ enabled: 'on' }))
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'echo_test']
    await engine.assemble({
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(declared) },
      ],
      contexts: [],
      variables: {},
    } as unknown as Parameters<typeof engine.assemble>[0], agent)
    expect(log.denies.length).toBe(1)
    engine.dispose()
    expect(log.lifts).toBe(1)
    expect(engine.isPtcAgent(agent)).toBe(false)
  })
  it('defers a binding that appears after the first assembly without changing the section', async () => {
    const { engine } = await harness(baseConfig({ enabled: 'on' }))
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const first = ['tool_search', 'tool_describe', 'tool_call', 'echo_test']
    const presentation = (names: readonly string[]) => ({
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(names) },
      ],
      contexts: [],
      variables: {},
    })
    const settled = await engine.assemble(presentation(first) as unknown as Parameters<typeof engine.assemble>[0], agent)
    const settledSdk = settled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    // The MCP server connects mid-session: the registry renders one more
    // binding, which the section parser must see even though its key is quoted.
    // The hyphen makes the generator render this member name quoted.
    const late = 'mcp__chrome-devtools__click'
    const result = await engine.assemble(presentation([...first, late]) as unknown as Parameters<typeof engine.assemble>[0], agent)
    const sdk = result.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    // Dropping the late member leaves the host's own text byte-identical, so the
    // harness has no changed section to re-send.
    expect(sdk).toBe(settledSdk)
    const manifest = result.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain(late)
    expect(log.denies.at(-1)).toContain(late)
    expect(engine.describe(late, agent)?.declaration).toContain(late)
  })
  it('hands the declaration back from tool_describe on a PTC scope', async () => {
    const { engine } = await harness(baseConfig({ enabled: 'on' }))
    const { agent } = mountableAgent()
    await engine.mountAgent(agent)
    const declared = ['tool_search', 'tool_describe', 'tool_call', 'mcp__demo__alpha']
    const presentation = {
      sections: [
        { name: 'tools:ptc-only', text: 'run_code is the only tool you can call directly' },
        { name: 'tools:sdk', text: ptcSdkText(declared) },
      ],
      contexts: [],
      variables: {},
    }
    await engine.assemble(presentation as unknown as Parameters<typeof engine.assemble>[0], agent)
    const schema = engine.describe('mcp__demo__alpha', agent)
    expect(schema?.name).toBe('mcp__demo__alpha')
    expect(schema?.declaration).toContain('mcp__demo__alpha')
  })
  it('falls back to a group summary when even names overflow the budget', async () => {
    const { ctx, engine } = await harness(baseConfig({ contextWindow: 2000, thresholdPct: 1, listingMaxTokens: 100 }))
    registerCatalog(ctx, 12)
    const assembly = await engine.assemble({ sections: [], contexts: [], tools: [...ctx.tools.getAll()], variables: {} }, undefined)
    const manifest = assembly.contexts.find(context => context.name === MANIFEST_CONTEXT)
    expect(manifest?.text).toContain('ungrouped')
  })
})

type TestContext = Awaited<ReturnType<typeof harness>>['ctx']

async function executeOne(ctx: TestContext, input: { callId: ReturnType<typeof ToolCallId>; name: string; arguments: unknown; signal: AbortSignal; agent?: Agent; [key: string]: unknown }) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments ?? {}) }],
    signal: input.signal,
    maxParallelToolCalls: 1,
    ...input.agent !== undefined ? { agent: input.agent } : {},
  })
  const result = batch.results.find(entry => entry.callId === input.callId)?.result
  if (result === undefined) throw new Error(`tool ${input.name} produced no result`)
  return result
}
describe('tool_call bridge', () => {
  it('executes the real tool by name and surfaces it to guards', async () => {
    const { ctx } = await harness()
    ctx.tools.register(echoTool)
    const seen: string[] = []
    ctx.tools.guard(exec => { seen.push(exec.name); return undefined })
    const result = await executeOne(ctx, {
      callId: ToolCallId('c1'),
      name: 'tool_call',
      arguments: { name: 'echo_test', arguments: { text: 'hi' } },
      signal: callSignal(),
    })
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.value as string)).toMatchObject({
      ok: true,
      value: 'hi',
      content: [{ type: 'text', text: 'hi' }],
      meta: null,
    })
    expect(seen).toContain('echo_test')
  })

  it("preserves the nested result's content, metadata, deferred contexts, and conclusion", async () => {
    const { ctx } = await harness()
    ctx.tools.register(richTool)
    const result = await executeOne(ctx, {
      callId: ToolCallId('c-rich'),
      name: 'tool_call',
      arguments: { name: 'rich_tool', arguments: {} },
      signal: callSignal(),
    })
    expect(result.isError).toBe(false)
    if (result.isError) return
    const parsed = JSON.parse(result.value as string) as Record<string, unknown>
    expect(parsed).toMatchObject({
      ok: true,
      value: 'rich',
      content: [{ type: 'text', text: 'rendered:rich' }],
      meta: { badge: 'rich' },
    })
    // The wrapper's own result mirrors the nested tool instead of hiding it.
    expect(result.content).toEqual([{ type: 'text', text: 'rendered:rich' }])
    expect(result.meta).toEqual({ badge: 'rich' })
    expect(result.additionalContexts).toHaveLength(1)
    expect(result.additionalContexts?.[0]?.content).toEqual([{ type: 'text', text: 'deferred note' }])
    expect(result.concludesTurn).toBe(true)
  })

  it('propagates a nested failure as the bridge failure', async () => {
    const { ctx } = await harness()
    ctx.tools.register(failingTool)
    const result = await executeOne(ctx, {
      callId: ToolCallId('c-fail'),
      name: 'tool_call',
      arguments: { name: 'explode_test', arguments: {} },
      signal: callSignal(),
    })
    expect(result.isError).toBe(true)
    if (!result.isError) return
    expect(result.error.message).toContain('inner boom')
    expect(result.content.map(block => 'text' in block ? block.text : '').join('')).toContain('inner boom')
  })

  it('rejects calls to bridge tools themselves', async () => {
    const { ctx } = await harness()
    const result = await executeOne(ctx, {
      callId: ToolCallId('c2'),
      name: 'tool_call',
      arguments: { name: 'tool_search', arguments: {} },
      signal: callSignal(),
    })
    expect(result.isError).toBe(true)
    if (result.isError) expect(result.error.message).toContain('not callable')
  })

  it('rejects unknown tool names', async () => {
    const { ctx } = await harness()
    const result = await executeOne(ctx, {
      callId: ToolCallId('c3'),
      name: 'tool_call',
      arguments: { name: 'no_such_tool' },
      signal: callSignal(),
    })
    expect(result.isError).toBe(true)
    if (result.isError) expect(result.error.message).toContain('no_such_tool')
  })
})

describe('tool_search bridge', () => {
  it('falls back to keyword matching when no matcher is configured', async () => {
    const { ctx } = await harness()
    ctx.tools.register(echoTool)
    const result = await executeOne(ctx, {
      callId: ToolCallId('c4'),
      name: 'tool_search',
      arguments: { query: 'echo' },
      signal: callSignal(),
    })
    const parsed = JSON.parse(result.value as string) as { mode: string; matches: Array<{ name: string }>; hint?: string }
    expect(parsed.mode).toBe('keyword')
    expect(parsed.matches[0]?.name).toBe('echo_test')
    expect(parsed.hint).toContain('rerank matcher')
  })

  it('returns reranked matches once a matcher is configured', async () => {
    const { ctx } = await harness()
    registerCatalog(ctx)
    await writeFile(join(home, RUNTIME_FILE), JSON.stringify({
      matcher: { endpoint: 'https://example.test/rerank', apiKey: 'sk', model: 'reranker' },
    }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ index: 0, relevance_score: 0.99 }] }),
    }))
    const result = await executeOne(ctx, {
      callId: ToolCallId('c5'),
      name: 'tool_search',
      arguments: { query: 'echo something' },
      signal: callSignal(),
    })
    const parsed = JSON.parse(result.value as string) as { mode: string; matches: Array<{ name: string }> }
    expect(parsed.mode).toBe('rerank')
    expect(parsed.matches[0]?.name).toBe('echo_test')
  })

  it('falls back to keyword matching when the rerank call fails', async () => {
    const { ctx } = await harness()
    ctx.tools.register(echoTool)
    await writeFile(join(home, RUNTIME_FILE), JSON.stringify({
      matcher: { endpoint: 'https://example.test/rerank', apiKey: 'sk', model: 'reranker' },
    }))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')))
    const result = await executeOne(ctx, {
      callId: ToolCallId('c6'),
      name: 'tool_search',
      arguments: { query: 'echo' },
      signal: callSignal(),
    })
    const parsed = JSON.parse(result.value as string) as { mode: string; matches: Array<{ name: string }>; hint?: string }
    expect(parsed.mode).toBe('keyword')
    expect(parsed.matches[0]?.name).toBe('echo_test')
    expect(parsed.hint).toContain('network down')
  })
})

describe('dynamic injection (warm set)', () => {
  it('injects searched tools into the visible context of the next assembly', async () => {
    const { ctx, engine } = await harness()
    registerCatalog(ctx)
    const agent = fakeAgent()
    const assembly = await engine.assemble({ sections: [], contexts: [], tools: [], variables: {} }, agent)
    expect((assembly.tools ?? []).map(tool => tool.name)).not.toContain('echo_test')

    const result = await executeOne(ctx, {
      callId: ToolCallId('w1'),
      name: 'tool_search',
      arguments: { query: 'echo' },
      signal: callSignal(),
      agent,
    })
    expect(JSON.parse(result.value as string)).toMatchObject({ mode: 'keyword' })

    const warmed = await engine.assemble({ sections: [], contexts: [], tools: [], variables: {} }, agent)
    expect((warmed.tools ?? []).map(tool => tool.name)).toContain('echo_test')
  })

  it('injects described tools into the visible context', async () => {
    const { ctx, engine } = await harness()
    registerCatalog(ctx)
    const agent = fakeAgent()
    await executeOne(ctx, {
      callId: ToolCallId('w2'),
      name: 'tool_describe',
      arguments: { name: 'echo_test' },
      signal: callSignal(),
      agent,
    })
    const warmed = await engine.assemble({ sections: [], contexts: [], tools: [], variables: {} }, agent)
    expect((warmed.tools ?? []).map(tool => tool.name)).toContain('echo_test')
  })

  it('evicts the least-recently-warmed tool beyond maxWarmTools', async () => {
    const { ctx, engine } = await harness(baseConfig({ maxWarmTools: 2 }))
    registerCatalog(ctx)
    const agent = fakeAgent()
    engine.warmTools(agent, ['filler_01', 'filler_02', 'filler_03'])
    expect(engine.warmNamesFor(agent)).toEqual(['filler_02', 'filler_03'])
    const assembly = await engine.assemble({ sections: [], contexts: [], tools: [], variables: {} }, agent)
    const names = (assembly.tools ?? []).map(tool => tool.name)
    expect(names).toContain('filler_02')
    expect(names).not.toContain('filler_01')
  })

  it('fills only free warm slots on search without evicting existing tools', async () => {
    const { ctx, engine } = await harness(baseConfig({ maxWarmTools: 3 }))
    registerCatalog(ctx)
    const agent = fakeAgent()
    engine.warmTools(agent, ['filler_09'])
    await executeOne(ctx, {
      callId: ToolCallId('w3'),
      name: 'tool_search',
      arguments: { query: 'filler', limit: 5 },
      signal: callSignal(),
      agent,
    })
    expect(engine.warmNamesFor(agent)).toEqual(['filler_09', 'filler_01', 'filler_02'])
  })

  it('leaves a full warm set unchanged after tool_search', async () => {
    const { ctx, engine } = await harness(baseConfig({ maxWarmTools: 2 }))
    registerCatalog(ctx)
    const agent = fakeAgent()
    engine.warmTools(agent, ['filler_09', 'filler_10'])
    await executeOne(ctx, {
      callId: ToolCallId('w4'),
      name: 'tool_search',
      arguments: { query: 'filler', limit: 3 },
      signal: callSignal(),
      agent,
    })
    expect(engine.warmNamesFor(agent)).toEqual(['filler_09', 'filler_10'])
  })
})

describe('agent-level tool restrictions', () => {
  it('denies the deferred catalog on the mounted agent scope', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    expect(log.denies).toHaveLength(1)
    const deny = log.denies[0] ?? []
    expect(deny).toContain('echo_test')
    expect(deny).toContain('filler_10')
    expect(deny).not.toContain('tool_search')
  })

  it('leaves a small catalog unrestricted under auto', async () => {
    const { ctx, engine } = await harness(baseConfig({ minCatalogSize: 100 }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    expect(log.denies).toHaveLength(0)
  })

  it('keeps warm tools out of the deny list', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    engine.warmTools(agent, ['filler_03'])
    await engine.mountAgent(agent)
    const deny = log.denies.at(-1) ?? []
    expect(deny).not.toContain('filler_03')
    expect(deny).toContain('filler_04')
  })

  it('reinstalls the restriction after the warm set changes', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    expect(log.denies[0]).toEqual(expect.arrayContaining(['filler_05']))
    engine.warmTools(agent, ['filler_05'])
    await engine.syncWarm(agent)
    expect(log.denies.at(-1)).not.toContain('filler_05')
  })

  it('lifts the restriction around a deferred dispatch and restores it', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const installs = log.denies.length
    const lifts = log.lifts
    const value = await engine.withDeferredVisible(agent, async () => 'ran')
    expect(value).toBe('ran')
    // The mounted restriction is disposed for the dispatch, then reinstalled.
    expect(log.denies).toHaveLength(installs + 1)
    expect(log.lifts).toBe(lifts + 1)
  })

  it('keeps a denied tool in the catalog for the bridge', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent } = mountableAgent()
    await engine.mountAgent(agent)
    expect(engine.knowsTool('filler_01', agent)).toBe(true)
    expect(engine.knowsTool('no_such_tool', agent)).toBe(false)
  })

  it('ignores the tools/change its own restriction emits', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    // A real registry emits `tools/change` for every scoped restriction change,
    // including the engine's own, so the fake agent emits it too. The plugin's
    // own listener is the one under test.
    const { agent, log } = mountableAgent('cascade-session', () => ctx.emit('tools/change'))
    await engine.mountAgent(agent)
    const installs = log.denies.length
    expect(installs).toBeGreaterThan(0)
    // A real registry change is what triggers a remount whose fresh restriction
    // emits `tools/change` again; that self-emission must not cascade.
    ctx.tools.register(filler(20))
    ctx.emit('tools/change')
    await new Promise(resolve => setTimeout(resolve, 20))
    // One external change remounts once; the engine's own restriction must not
    // re-enter the refresh and cascade.
    expect(log.denies.length).toBe(installs + 1)
  })

  it('does not reinstall an unchanged restriction on every assembly', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const installs = log.denies.length
    const assembly = { sections: [], contexts: [], tools: [], variables: {} }
    await engine.assemble(assembly, agent)
    await engine.assemble(assembly, agent)
    // Assemblies run every step; an unchanged deny set must leave it alone.
    expect(log.denies.length).toBe(installs)
  })

  it('re-reads the catalog when the registry changes', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    ctx.tools.register(filler(20))
    await engine.refreshAgents()
    expect(log.denies.at(-1)).toContain('filler_20')
  })

  it('drops a row hidden by an upstream restriction instead of resurrecting it', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent } = mountableAgent()
    engine.warmTools(agent, ['filler_03'])
    await engine.mountAgent(agent)
    expect(engine.knowsTool('filler_03', agent)).toBe(true)
    const original = ctx.tools.getAll.bind(ctx.tools)
    const spy = vi.spyOn(ctx.tools, 'getAll').mockImplementation((scope) => {
      const all = original(scope)
      return scope === agent ? all.filter(tool => tool.name !== 'filler_03') : all
    })
    try {
      await engine.refreshAgents()
      expect(engine.knowsTool('filler_03', agent)).toBe(false)
      // A row hidden only by this engine's own denial remains bridge-reachable.
      expect(engine.knowsTool('filler_01', agent)).toBe(true)
    } finally {
      spy.mockRestore()
    }
    await engine.refreshAgents()
    expect(engine.knowsTool('filler_03', agent)).toBe(true)
  })

  it('forgets a disposed agent', async () => {
    const { ctx, engine } = await harness(baseConfig({ enabled: 'on' }))
    registerCatalog(ctx)
    const { agent, log } = mountableAgent()
    await engine.mountAgent(agent)
    const installs = log.denies.length
    engine.unmountAgent(agent)
    await engine.refreshAgents()
    expect(log.denies).toHaveLength(installs)
  })
})

describe('setup tools and skill', () => {
  it('tool_slimmer_update_config persists groups to the user file', async () => {
    const { ctx } = await harness()
    const result = await executeOne(ctx, {
      callId: ToolCallId('c7'),
      name: 'tool_slimmer_update_config',
      arguments: { scope: 'user', groups: [{ name: 'git', tools: ['echo_test'] }] },
      signal: callSignal(),
    })
    const parsed = JSON.parse(result.value as string) as { path: string; groups: Array<{ name: string }> }
    expect(parsed.path).toBe(userConfigPath())
    expect(parsed.groups[0]?.name).toBe('git')
    const onDisk = JSON.parse(await readFile(userConfigPath(), 'utf8')) as { groups: Array<{ tools: string[] }> }
    expect(onDisk.groups[0]?.tools).toEqual(['echo_test'])
  })

  it('tool_slimmer_update_config rejects invalid input', async () => {
    const { ctx } = await harness()
    const result = await executeOne(ctx, {
      callId: ToolCallId('c8'),
      name: 'tool_slimmer_update_config',
      arguments: { scope: 'banana' },
      signal: callSignal(),
    })
    // The enum in the tool schema rejects the value before the body runs.
    expect(result.isError).toBe(true)
  })

  it('registers the onboarding skill', async () => {
    const { ctx } = await harness()
    const skills = await ctx.skills.list({ cwd: home })
    expect(skills.map(skill => skill.name)).toContain('tool-slimmer-setup')
  })

  it('tool_slimmer_catalog annotates deferred vs eager tools', async () => {
    const { ctx } = await harness()
    registerCatalog(ctx)
    const result = await executeOne(ctx, {
      callId: ToolCallId('c9'),
      name: 'tool_slimmer_catalog',
      arguments: {},
      signal: callSignal(),
    })
    const parsed = JSON.parse(result.value as string) as { tools: Array<{ name: string; deferred: boolean }> }
    const byName = new Map(parsed.tools.map(tool => [tool.name, tool.deferred]))
    expect(byName.get('echo_test')).toBe(true) // deferred
    expect(byName.get('tool_search')).toBe(false) // forced eager
    expect(byName.get('tool_slimmer_catalog')).toBe(false)
  })

  it('tool_slimmer_update_config writes a project config using the session workspace', async () => {
    const { ctx } = await harness()
    const agent = fakeAgent('proj-session', join(home, 'proj'))
    const result = await executeOne(ctx, {
      callId: ToolCallId('c10'),
      name: 'tool_slimmer_update_config',
      arguments: { scope: 'project', groups: [{ name: 'git', tools: ['echo_test'] }] },
      signal: callSignal(),
      agent,
    })
    const parsed = JSON.parse(result.value as string) as { path: string; scope: string }
    expect(parsed.scope).toBe('project')
    expect(parsed.path).toBe(join(home, 'proj', '.dsh', RUNTIME_FILE))
    const onDisk = JSON.parse(await readFile(join(home, 'proj', '.dsh', RUNTIME_FILE), 'utf8')) as { scope: string }
    expect(onDisk.scope).toBe('project')
  })
})
