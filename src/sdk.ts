/**
 * Strict `ptc` scopes keep their collapsed tool table (`run_code` only) and
 * carry every tool declaration in the `tools:sdk` prompt section instead. This
 * module re-renders that section from the same disclosed surface the plugin
 * applies to a native table, so deferred tools stop costing prompt tokens while
 * the bridge tools stay callable from inside `run_code`.
 * @module dsh-tool-search/sdk
 */

import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'

/** The `dsh-tools` prompt section carrying the generated PTC declarations. */
export const SDK_SECTION = 'tools:sdk'

/**
 * Framing header for the catalog injected into a strict `ptc` scope. The bridge
 * tools are declared there, but a direct call to one fails: only `run_code` is
 * callable by name, so the native header's call instructions would name calls
 * this scope rejects.
 */
export const PTC_MANIFEST_HEADER =
  'Deferred tool catalog — these tools are NOT declared in the generated SDK. Inside run_code, call `await tools.tool_search({ query })` to rank them and `await tools.tool_describe({ name })` to load its declaration, then invoke one with `await tools.<name>({ ... })` from a later turn. A searched or described tool is declared in your SDK again for later turns.'

/** One entry of the declaration list the PTC generators consume. */
export type SdkSchema = ToolSchema & { readonly output: unknown }

/** The canonical output schema the generators render for one declared tool. */
export type SdkOutput = SdkSchema['output']

/** The syntax a resolved PTC generator was rendering instructions for. */
export type SdkProgramFormat = 'function-body' | 'repl'

/** One PTC code generator: the TypeScript or the Python `tools:sdk` renderer. */
export type SdkRenderer = (schemas: readonly SdkSchema[], programFormat?: SdkProgramFormat) => string

/** The part of a harness package that renders `tools:sdk` text. */
export type SdkRenderers = {
  readonly renderToolsSdk?: SdkRenderer
  readonly renderToolsSdkPy?: SdkRenderer
}

/**
 * Harness packages that have carried the PTC generators, newest first.
 * `@deepseek-ai/dsh-tools` stopped exporting them in dsh 0.2.1-rc.3, where the
 * PTC executor package took them over; dsh 0.3.0 renamed that package to
 * `@deepseek-ai/dsh-tool-registry-ptc`, so both names are candidates. Either
 * package is missing from some installations — the registry package is not
 * published for every harness version — so a static import of either one
 * breaks the other.
 */
const SDK_RENDERER_PACKAGES = [
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-tool-executor-ptc',
  '@deepseek-ai/dsh-tools',
] as const

let resolved: Promise<SdkRenderers> | undefined

/** The heading prefix of one Markdown-style SDK declaration (dsh 0.4+). */
const MARKDOWN_SDK_MARKER = 'Available `run_code` tool `'

/**
 * Resolve the PTC generators at run time. A harness carrying neither package
 * loads the plugin with the section rewrite disabled instead of failing the
 * whole import graph: the declaration rewrite is one feature, not the plugin.
 * @returns the first package exporting `renderToolsSdk`, otherwise empty.
 */
export function loadSdkRenderers(): Promise<SdkRenderers> {
  resolved ??= (async (): Promise<SdkRenderers> => {
    for (const specifier of SDK_RENDERER_PACKAGES) {
      try {
        const module = await import(specifier) as unknown as SdkRenderers
        if (typeof module.renderToolsSdk === 'function') return module
      } catch {
        // Not installed in this harness; the next candidate may carry it.
      }
    }
    return {}
  })()
  return resolved
}

/**
 * The generator an existing section's text came from. The language is read from
 * the text because it is the only public carrier of the PTC language;
 * re-rendering under the other language would replace the model's programming
 * surface, so unrecognized text keeps the section untouched.
 * @param text - the resolved `tools:sdk` text.
 * @param renderers - the resolved generators of this harness.
 * @returns the matching renderer, or undefined when the language is unknown.
 */
export function rendererFor(text: string, renderers: SdkRenderers): SdkRenderer | undefined {
  if (text.includes('interface ToolArgsMap')) return renderers.renderToolsSdk
  if (text.includes('TypedDict')) return renderers.renderToolsSdkPy
  if (text.includes(MARKDOWN_SDK_MARKER)) return renderers.renderToolsSdk
  return undefined
}

/** One `Available ...` declaration block in the Markdown-style `tools:sdk` section. */
const MARKDOWN_BLOCK = /^Available `run_code` tool `((?:\\`|[^`])+)`:\n[\s\S]*?\n```(?=\n|$)/gm

/** Restore the backtick escaping the Markdown heading applies to a tool name. */
function unescapeName(raw: string): string {
  return raw.replaceAll('\\`', '`')
}

/**
 * The program syntax an existing Markdown-style section was rendered for.
 * Only `function-body` changes the fixed instructions; every other syntax gets
 * the neutral "program to execute" wording.
 * @param text - the resolved `tools:sdk` text.
 * @returns `function-body`, `repl` for the other syntaxes, or undefined.
 */
function programFormatOf(text: string): SdkProgramFormat | undefined {
  if (text.includes('the body of an async TypeScript function')) return 'function-body'
  if (text.includes('the program to execute')) return 'repl'
  return undefined
}

/**
 * Project the disclosed surface into the declaration list the PTC generators
 * consume. The harness reads the output schema from the same registry
 * definition.
 * @param tools - the disclosed schemas (eager core plus bridges).
 * @param outputOf - the registered output schema for one tool name, if any.
 * @returns the schemas to declare, in the given order.
 */
export function sdkSchemas(
  tools: readonly ToolSchema[],
  outputOf: (name: string) => SdkOutput | undefined,
): SdkSchema[] {
  // A definition observed mid-registration has no output schema yet; the
  // renderer reads an annotation-only node as unconstrained JSON, which keeps
  // the declaration list complete instead of dropping a callable tool.
  return tools.map(tool => ({ ...tool, output: outputOf(tool.name) ?? {} }))
}

/**
 * Rewrite the `tools:sdk` section so it declares only `schemas`. The tool table
 * is left alone: a strict `ptc` scope's table is the `run_code` transport, and
 * replacing it is what removed the transport from the prompt.
 * @param assembly - the settled assembly from the waterfall chain.
 * @param schemas - the declarations the section should carry.
 * @param renderers - the generators to use, defaulting to this harness's own.
 * @returns the assembly with the rewritten section, or the same assembly when
 * the section is absent or its generator is unknown.
 */
export async function applySdkSection<T extends PromptPresentation>(
  assembly: T,
  schemas: readonly SdkSchema[],
  renderers?: SdkRenderers,
): Promise<T> {
  const section = assembly.sections.find(entry => entry.name === SDK_SECTION)
  if (section === undefined) return assembly
  const renderer = rendererFor(section.text, renderers ?? await loadSdkRenderers())
  if (renderer === undefined) return assembly
  const text = renderer(schemas, programFormatOf(section.text))
  return {
    ...assembly,
    sections: assembly.sections.map(entry => (entry.name === SDK_SECTION ? { ...entry, text } : entry)),
  } as T
}

/** One tool declaration parsed out of a generated `tools:sdk` section. */
export interface SdkDeclaration {
  /** The tool name, as declared in the generated `ToolArgsMap`. */
  readonly name: string
  /** The JSDoc summary the host rendered above the declaration, if any. */
  readonly description: string
  /** The exact `ToolArgsMap` member block, including its indentation. */
  readonly declaration: string
}

/**
 * A member line of a generated interface: two-space indent, `name:` or
 * `name?:`. Names that are not TypeScript identifiers (an MCP tool such as
 * `mcp__chrome-devtools__click` contains a hyphen) are rendered quoted.
 */
const MEMBER_START = /^ {2}(?:"([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))\??: /
/** The opening line of a JSDoc block on a generated member (member level). */
const DOC_OPEN = /^ {2}\/\*\*/
/** The closing line of a JSDoc block. */
const DOC_CLOSE = /\*\/\s*$/

/** One parsed member of a generated interface. */
interface SdkMember {
  readonly name: string
  readonly lines: readonly string[]
  readonly doc: readonly string[]
}

/**
 * Locate one generated interface by the line that opens it and the `}` line
 * that closes it. Generated members are indented, so only the interface's own
 * closing brace sits at column zero.
 * @param lines - the section text split into lines.
 * @param name - interface name (`ToolArgsMap` or `ToolOutputMap`).
 * @returns the opening and closing line indexes, or undefined when absent.
 */
function interfaceRange(lines: readonly string[], name: string): { open: number; close: number } | undefined {
  const open = lines.findIndex(line => line.trim() === `interface ${name} {`)
  if (open < 0) return undefined
  const close = lines.findIndex((line, index) => index > open && line === '}')
  if (close < 0) return undefined
  return { open, close }
}

/**
 * Split one interface body into member blocks, attaching each preceding JSDoc
 * comment to its member.
 * @param body - the interface body lines, without the brace lines.
 * @returns member blocks in declaration order.
 */
function sdkMembers(body: readonly string[]): SdkMember[] {
  const members: SdkMember[] = []
  let doc: string[] = []
  let inDoc = false
  let current: { name: string; lines: string[]; doc: string[] } | undefined
  for (const line of body) {
    if (inDoc) {
      doc.push(line)
      if (DOC_CLOSE.test(line)) inDoc = false
      continue
    }
    if (DOC_OPEN.test(line)) {
      doc.push(line)
      inDoc = !DOC_CLOSE.test(line)
      continue
    }
    const match = MEMBER_START.exec(line)
    if (match !== null) {
      if (current !== undefined) members.push(current)
      current = { name: match[1] ?? match[2] ?? match[3] ?? '', lines: [...doc, line], doc }
      doc = []
      continue
    }
    if (current !== undefined) current.lines.push(line)
    else if (line.trim() !== '') doc = []
  }
  if (current !== undefined) members.push(current)
  return members
}

/**
 * Flatten one JSDoc block into a single-line description.
 * @param doc - the comment lines, as rendered in the section.
 * @returns the description text, or `''` when the member carries none.
 */
function sdkDescription(doc: readonly string[]): string {
  const text = doc
    .map(line => line.replace(/^\s*\/\*\*/, '').replace(/\*\/\s*$/, '').replace(/^\s*\*\s?/, ''))
    .join(' ')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Parse the declarations a strict `ptc` section lists. A PTC root answers
 * `ctx.tools` with the `run_code` transport alone, so this rendered section is
 * the only surface that carries the program bindings' names and declarations.
 * @param text - the resolved `tools:sdk` section text.
 * @returns the declared tools in section order; empty when the section has no
 *   recognizable `ToolArgsMap`.
 */
export function parseSdkDeclarations(text: string): SdkDeclaration[] {
  if (text.includes(MARKDOWN_SDK_MARKER)) return parseMarkdownDeclarations(text)
  const lines = text.split('\n')
  const range = interfaceRange(lines, 'ToolArgsMap')
  if (range === undefined) return []
  return sdkMembers(lines.slice(range.open + 1, range.close)).map(member => ({
    name: member.name,
    description: sdkDescription(member.doc),
    declaration: member.lines.join('\n'),
  }))
}

/**
 * The prose a Markdown-style declaration prints between its heading and its
 * signature block.
 * @param block - one complete declaration block.
 * @returns the collapsed description, or `''` when the block has none.
 */
function markdownDescription(block: string): string {
  const lines = block.split('\n').slice(1)
  const fence = lines.findIndex(line => line.trimStart().startsWith('```'))
  const prose = (fence === -1 ? lines : lines.slice(0, fence))
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return prose.replace(/^\\(?=[#`])/, '')
}

/**
 * Parse the Markdown-style declarations rendered by dsh 0.4's TypeScript SDK
 * generator. Each block is self-contained, so the declaration keeps its heading,
 * description, and signature exactly as the host printed them.
 * @param text - the resolved `tools:sdk` section text.
 * @returns declarations in section order.
 */
function parseMarkdownDeclarations(text: string): SdkDeclaration[] {
  const declarations: SdkDeclaration[] = []
  for (const match of text.matchAll(MARKDOWN_BLOCK)) {
    declarations.push({
      name: unescapeName(match[1] ?? ''),
      description: markdownDescription(match[0]),
      declaration: match[0],
    })
  }
  return declarations
}

/**
 * Rewrite one generated interface to keep only the members named in `keep`.
 * @param text - the section text.
 * @param name - interface name.
 * @param keep - member names to keep.
 * @returns the rewritten text, or the input when the interface is absent.
 */
function filterInterface(text: string, name: string, keep: ReadonlySet<string>): string {
  const lines = text.split('\n')
  const range = interfaceRange(lines, name)
  if (range === undefined) return text
  const kept = sdkMembers(lines.slice(range.open + 1, range.close))
    .filter(member => keep.has(member.name))
    .flatMap(member => member.lines)
  return [...lines.slice(0, range.open + 1), ...kept, ...lines.slice(range.close)].join('\n')
}

/**
 * Drop the declarations of deferred tools from a rendered `tools:sdk` section.
 * Every kept member block stays byte-identical to the host's own rendering,
 * which a re-render from catalog rows cannot guarantee: a PTC scope exposes no
 * parameter schemas for its bindings.
 * @param text - the resolved `tools:sdk` section text.
 * @param keep - tool names that stay declared.
 * @returns the filtered section text (the input when nothing was filtered).
 */
export function filterSdkDeclarations(text: string, keep: ReadonlySet<string>): string {
  if (text.includes(MARKDOWN_SDK_MARKER)) return filterMarkdownDeclarations(text, keep)
  // The output map mirrors the argument map by name; both must drop a member.
  return filterInterface(filterInterface(text, 'ToolOutputMap', keep), 'ToolArgsMap', keep)
}

/**
 * Drop the complete declaration blocks the Markdown-style generator printed
 * for deferred tools, leaving the preamble and every kept block byte-identical.
 * @param text - the resolved `tools:sdk` section text.
 * @param keep - tool names that stay declared.
 * @returns the filtered section text (the input when nothing was filtered).
 */
function filterMarkdownDeclarations(text: string, keep: ReadonlySet<string>): string {
  const blocks = [...text.matchAll(MARKDOWN_BLOCK)].map(match => ({
    name: unescapeName(match[1] ?? ''),
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
    text: match[0],
  }))
  if (blocks.length === 0 || blocks.every(block => keep.has(block.name))) return text
  const prefix = text.slice(0, blocks[0]!.start)
  const suffix = text.slice(blocks[blocks.length - 1]!.end)
  const kept = blocks.filter(block => keep.has(block.name)).map(block => block.text)
  if (kept.length === 0) return prefix.replace(/\s+$/, '') + suffix
  return prefix + kept.join('\n\n') + suffix
}
