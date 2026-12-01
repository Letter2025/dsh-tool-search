/**
 * The `ctx.tools` seam, across the harness versions this plugin runs on.
 *
 * `dsh` 0.2.3 removed `ctx.tools.schemas(scope, toolSet)`; the registry now
 * exposes `getAll(scope)` and `get(name, scope)` and drops the per-step
 * `ResolvedToolSet` argument. `ResolvedToolSet` is no longer exported either,
 * so this module keeps its own structural view and resolves the spelling at
 * call time: an older harness keeps its exact previous path, and a newer one
 * falls back to the registry listing, which returns the same
 * name/description/parameters the catalog needs.
 *
 * @module dsh-tool-search/tools-compat
 */

import type { ToolSchema } from '@deepseek-ai/dsh-llm'

/**
 * The step's resolved tool set. Harnesses up to 0.2.2 pass one to `schemas()`;
 * 0.2.3 dropped both the argument and the exported type, so it stays opaque
 * here and simply travels along when a seam still accepts it.
 */
export type StepToolSet = unknown

/** One tool definition as either seam returns it: a model schema plus its output declaration. */
export interface ToolLike extends ToolSchema {
  readonly output?: { readonly schema?: ToolSchema['parameters'] }
}

/** The `ctx.tools` members this plugin reads, as either harness spells them. */
export interface ToolSourceLike {
  /** 0.2.3+: the entries the viewing scope's root declares. */
  readonly getAll?: (scope?: object) => readonly ToolLike[]
  /** Up to 0.2.2: the model-visible schemas for one scope and step. */
  readonly schemas?: (scope?: object, toolSet?: StepToolSet) => readonly ToolSchema[]
  /** Every version: one named entry of the viewing scope's root. */
  readonly get?: (name: string, scope?: object, toolSet?: StepToolSet) => ToolLike | undefined
}

/**
 * The model-visible schemas for one scope.
 *
 * Prefers `schemas()` so an older harness keeps byte-identical behavior,
 * including its per-step tool-set narrowing. A harness without it (0.2.3+)
 * falls back to `getAll()`, whose `ToolDefinition` entries carry the same
 * `name`, `description`, and `parameters` the catalog consumes.
 *
 * @param tools - the registry seam for this harness.
 * @param scope - the viewing agent, or undefined for the global view.
 * @param toolSet - the step's resolved tool set, when the harness supplies one.
 * @returns the visible schemas, or an empty list when neither member exists.
 */
export function visibleSchemas(
  tools: ToolSourceLike,
  scope?: object,
  toolSet?: StepToolSet,
): readonly ToolSchema[] {
  if (typeof tools.schemas === 'function') return tools.schemas(scope, toolSet)
  if (typeof tools.getAll === 'function') return tools.getAll(scope)
  return []
}

/**
 * The declared output schema of one tool, for the `tools:sdk` declaration rewrite.
 * @param tools - the registry seam for this harness.
 * @param name - the tool name.
 * @param scope - the viewing agent, or undefined for the global view.
 * @param toolSet - the step's resolved tool set, when the harness supplies one.
 * @returns that tool's `output.schema`, or undefined when unknown or undeclared.
 */
export function outputSchemaOf(
  tools: ToolSourceLike,
  name: string,
  scope?: object,
  toolSet?: StepToolSet,
): ToolSchema['parameters'] | undefined {
  // An older seam reads the tool set; a newer one ignores the extra argument.
  return tools.get?.(name, scope, toolSet)?.output?.schema
}

/**
 * Whether the viewing scope can call one tool at all.
 * @param tools - the registry seam for this harness.
 * @param name - the tool name.
 * @param scope - the viewing agent, or undefined for the global view.
 * @returns true when the scope's root holds that name.
 */
export function hasTool(tools: ToolSourceLike, name: string, scope?: object): boolean {
  return tools.get?.(name, scope) !== undefined
}
