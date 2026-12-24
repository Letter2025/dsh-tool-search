import { describe, expect, it } from 'vitest'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { applySdkSection, filterSdkDeclarations, parseSdkDeclarations, PTC_MANIFEST_HEADER, SDK_SECTION, sdkSchemas, type SdkSchema } from '../src/sdk.ts'

function assembly(sections: ReadonlyArray<Pick<PromptAssembly['sections'][number], 'name' | 'text'>>): PromptAssembly {
  return {
    sections: sections.map(({ name, text }, index) => ({ name, text, order: index })),
    contexts: [],
    tools: [],
    variables: {},
    systemUpdates: () => [],
  }
}

const TS_TEXT = [
  '## Writing code for run_code',
  '',
  '```ts',
  'interface ToolArgsMap {',
  '  echo_test: { text: string };',
  '}',
  '```',
].join('\n')

const PY_TEXT = [
  '## Writing code for run_code',
  '',
  '```python',
  'class ToolArgsMap(TypedDict):',
  '    echo_test: EchoTestArgs',
  '```',
].join('\n')

const SEARCH = { name: 'tool_search', description: 'search the catalog', parameters: { type: 'object', properties: {} } }

describe('sdkSchemas', () => {
  it('carries the registered output schema into the declaration', () => {
    expect(sdkSchemas([SEARCH], () => ({ type: 'string' }))).toEqual([{ ...SEARCH, output: { type: 'string' } }])
  })

  it('falls back to the unconstrained schema when the definition is gone', () => {
    expect(sdkSchemas([SEARCH], () => undefined)[0]?.output).toEqual({})
  })
})

describe('applySdkSection', () => {
  // The generators are resolved from the harness at run time, so these cases
  // hand in their own: a rewrite test must fail when the dispatch is wrong, not
  // when the installed harness moves a renderer again.
  const renderers = {
    renderToolsSdk: (schemas: readonly SdkSchema[]) => 'TS ' + schemas.map(schema => schema.name).join(','),
    renderToolsSdkPy: (schemas: readonly SdkSchema[]) => 'PY ' + schemas.map(schema => schema.name).join(','),
  }

  it('re-renders a TypeScript section with only the declared tools', async () => {
    const input = assembly([{ name: SDK_SECTION, text: TS_TEXT }])
    const result = await applySdkSection(input, sdkSchemas([SEARCH], () => ({ type: 'string' })), renderers)
    const text = result.sections[0]?.text ?? ''
    expect(text).toBe('TS tool_search')
    expect(result.sections[0]?.name).toBe(SDK_SECTION)
  })

  it('re-renders a Python section with the Python generator', async () => {
    const result = await applySdkSection(assembly([{ name: SDK_SECTION, text: PY_TEXT }]), sdkSchemas([SEARCH], () => ({ type: 'string' })), renderers)
    expect(result.sections[0]?.text).toBe('PY tool_search')
  })

  it('leaves a section from an unknown generator untouched', async () => {
    const input = assembly([{ name: SDK_SECTION, text: '## Generated declarations' }])
    expect(await applySdkSection(input, [], renderers)).toBe(input)
  })

  it('leaves an assembly without the section untouched', async () => {
    const input = assembly([{ name: 'tools:ptc-only', text: 'only run_code is callable' }])
    expect(await applySdkSection(input, [], renderers)).toBe(input)
  })

  it('keeps the section when the harness carries no generator', async () => {
    const input = assembly([{ name: SDK_SECTION, text: TS_TEXT }])
    expect(await applySdkSection(input, sdkSchemas([SEARCH], () => ({ type: 'string' })), {})).toBe(input)
  })

  it('renders with the generator the installed harness exports', async () => {
    const result = await applySdkSection(assembly([{ name: SDK_SECTION, text: TS_TEXT }]), sdkSchemas([SEARCH], () => ({ type: 'string' })))
    const text = result.sections[0]?.text ?? ''
    expect(text).toContain('Available `run_code` tool `tool_search`')
    expect(text).toContain('tools.tool_search:')
    expect(text).toContain('tool_search')
    expect(text).not.toContain('echo_test')
  })
})

describe('PTC_MANIFEST_HEADER', () => {
  it('names the transport and the in-program bridge calls', () => {
    expect(PTC_MANIFEST_HEADER).toContain('run_code')
    expect(PTC_MANIFEST_HEADER).toContain('tools.tool_search')
    expect(PTC_MANIFEST_HEADER).toContain('tools.tool_describe')
  })
})
/** The character the generator wraps around a member name that is not a TS identifier. */
const DQUOTE = String.fromCharCode(34)

/** A generated section whose MCP tool names must be rendered quoted. */
const QUOTED_TEXT = [
  'interface ToolArgsMap {',
  '  read: {',
  '    path: string;',
  '  };',
  '  ' + DQUOTE + 'mcp__demo__click' + DQUOTE + ': {',
  '    uid: string;',
  '  };',
  '  ' + DQUOTE + 'mcp__demo__close' + DQUOTE + ': {',
  '    pageId: number;',
  '  };',
  '}',
  '',
  'interface ToolOutputMap {',
  '  read: {',
  '    text: string;',
  '  };',
  '  ' + DQUOTE + 'mcp__demo__click' + DQUOTE + ': {',
  '    ok: boolean;',
  '  };',
  '}',
].join('\n')

describe('quoted member names', () => {
  it('parses an MCP tool name the generator rendered quoted', () => {
    expect(parseSdkDeclarations(QUOTED_TEXT).map(declaration => declaration.name)).toEqual(['read', 'mcp__demo__click', 'mcp__demo__close'])
  })

  it('drops a quoted deferred member from both maps', () => {
    const filtered = filterSdkDeclarations(QUOTED_TEXT, new Set(['read']))
    expect(filtered).not.toContain('mcp__demo__click')
    expect(filtered).not.toContain('mcp__demo__close')
    expect(parseSdkDeclarations(filtered).map(declaration => declaration.name)).toEqual(['read'])
  })
})

/** A generated PTC section: two bindings in both maps, plus fixed preambles. */
const PTC_TEXT = [
  'Program-only SDK bindings:',
  '',
  'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
  '',
  'interface ToolArgsMap {',
  '  /** Search the deferred catalog. */',
  '  tool_search: {',
  '    /** The query text. */',
  '    query: string;',
  '  } & Record<string, JsonValue>;',
  '  /** Read an MCP resource. */',
  '  read_mcp_resource: {',
  '    server: string;',
  '  };',
  '}',
  '',
  'interface ToolOutputMap {',
  '  /** Search the deferred catalog. */',
  '  tool_search: {',
  '    matches: string[];',
  '  };',
  '  /** Read an MCP resource. */',
  '  read_mcp_resource: {',
  '    text: string;',
  '  };',
  '}',
  '',
  'type ToolName = keyof ToolOutputMap',
].join('\n')

describe('parseSdkDeclarations', () => {
  const declarations = parseSdkDeclarations(PTC_TEXT)

  it('reads every binding the generated ToolArgsMap declares', () => {
    expect(declarations.map(declaration => declaration.name)).toEqual(['tool_search', 'read_mcp_resource'])
  })

  it('attaches the member JSDoc as the description', () => {
    expect(declarations[0]?.description).toBe('Search the deferred catalog.')
    expect(declarations[1]?.description).toBe('Read an MCP resource.')
  })

  it('keeps each member block byte-identical to the section', () => {
    expect(declarations[1]?.declaration).toBe(['  /** Read an MCP resource. */', '  read_mcp_resource: {', '    server: string;', '  };'].join('\n'))
  })

  it('ignores a section with no generated interface', () => {
    expect(parseSdkDeclarations('## Generated declarations')).toEqual([])
  })
})

describe('filterSdkDeclarations', () => {
  it('drops a deferred member from both generated maps', () => {
    const filtered = filterSdkDeclarations(PTC_TEXT, new Set(['tool_search']))
    expect(filtered).not.toContain('read_mcp_resource')
    expect(filtered).toContain('tool_search')
    expect(filtered).toContain('type ToolName = keyof ToolOutputMap')
    expect(parseSdkDeclarations(filtered).map(declaration => declaration.name)).toEqual(['tool_search'])
  })

  it('keeps the preamble and trailer untouched around a filtered interface', () => {
    const filtered = filterSdkDeclarations(PTC_TEXT, new Set(['tool_search']))
    expect(filtered.startsWith('Program-only SDK bindings:')).toBe(true)
    expect(filtered.endsWith('type ToolName = keyof ToolOutputMap')).toBe(true)
  })

  it('is idempotent', () => {
    const once = filterSdkDeclarations(PTC_TEXT, new Set(['tool_search']))
    expect(filterSdkDeclarations(once, new Set(['tool_search']))).toBe(once)
  })

  it('returns the section unchanged when every declaration is kept', () => {
    expect(filterSdkDeclarations(PTC_TEXT, new Set(['tool_search', 'read_mcp_resource']))).toBe(PTC_TEXT)
  })

  it('returns a section without a generated interface unchanged', () => {
    expect(filterSdkDeclarations('## Generated declarations', new Set())).toBe('## Generated declarations')
  })
})

/** One Markdown-style declaration as the dsh 0.4 TypeScript generator prints it. */
const MARKDOWN_TEXT = [
  '## Writing code for run_code',
  '',
  'Program-only SDK bindings:',
  '',
  '```ts',
  'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
  '```',
  '',
  'Available `run_code` tool `tool_search`:',
  '',
  'search the catalog',
  '```ts',
  'tools.tool_search: (args: Record<string, JsonValue>) => Promise<string>',
  '```',
  '',
  'Available `run_code` tool `read_mcp_resource`:',
  '',
  'Read an MCP resource.',
  '```ts',
  'tools.read_mcp_resource: (args: {',
  '  server: string;',
  '}) => Promise<{',
  '  text: string;',
  '}>',
  '```',
].join('\n')

describe('Markdown-style SDK declarations', () => {
  const declarations = parseSdkDeclarations(MARKDOWN_TEXT)

  it('reads every declaration block the generator printed', () => {
    expect(declarations.map(declaration => declaration.name)).toEqual(['tool_search', 'read_mcp_resource'])
  })

  it('keeps each description and complete block', () => {
    expect(declarations[0]?.description).toBe('search the catalog')
    expect(declarations[1]?.description).toBe('Read an MCP resource.')
    expect(declarations[1]?.declaration).toContain('tools.read_mcp_resource: (args: {')
    expect(declarations[1]?.declaration).toContain('```')
  })

  it('drops a deferred tool block and keeps the preamble and kept block byte-identical', () => {
    const filtered = filterSdkDeclarations(MARKDOWN_TEXT, new Set(['tool_search']))
    expect(filtered).not.toContain('read_mcp_resource')
    expect(filtered).toContain(declarations[0]!.declaration)
    expect(filtered.startsWith('## Writing code for run_code')).toBe(true)
    expect(parseSdkDeclarations(filtered).map(declaration => declaration.name)).toEqual(['tool_search'])
  })

  it('returns the section unchanged when every declaration is kept', () => {
    expect(filterSdkDeclarations(MARKDOWN_TEXT, new Set(['tool_search', 'read_mcp_resource']))).toBe(MARKDOWN_TEXT)
  })

  it('is idempotent', () => {
    const once = filterSdkDeclarations(MARKDOWN_TEXT, new Set(['tool_search']))
    expect(filterSdkDeclarations(once, new Set(['tool_search']))).toBe(once)
  })
})
