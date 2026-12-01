import { describe, expect, it } from 'vitest'
import { hasTool, outputSchemaOf, visibleSchemas, type ToolSourceLike } from '../src/tools-compat.ts'

const parameters = { type: 'object', properties: { text: { type: 'string' } } }

const schemaEntry = { name: 'echo_test', description: 'echo', parameters }

const definition = {
  name: 'echo_test',
  description: 'echo',
  parameters,
  output: { schema: { type: 'string' } },
}

describe('visibleSchemas', () => {
  it('prefers schemas() and forwards the step tool set', () => {
    const seen: unknown[] = []
    const tools: ToolSourceLike = {
      schemas(scope, toolSet) {
        seen.push(scope, toolSet)
        return [schemaEntry]
      },
      getAll: () => [definition],
    }
    const scope = { session: {} }
    const toolSet = { names: ['echo_test'] }
    expect(visibleSchemas(tools, scope, toolSet)).toEqual([schemaEntry])
    expect(seen).toEqual([scope, toolSet])
  })

  it('falls back to getAll() when the harness dropped schemas()', () => {
    const seen: unknown[] = []
    const tools: ToolSourceLike = {
      getAll(scope) {
        seen.push(scope)
        return [definition]
      },
    }
    const scope = { session: {} }
    expect(visibleSchemas(tools, scope)).toEqual([definition])
    expect(seen).toEqual([scope])
  })

  it('reads the global view when no scope is supplied', () => {
    const tools: ToolSourceLike = { getAll: () => [definition] }
    expect(visibleSchemas(tools)).toEqual([definition])
  })

  it('returns an empty list when neither member exists', () => {
    expect(visibleSchemas({})).toEqual([])
  })
})

describe('outputSchemaOf', () => {
  it('reads output.schema through the older three-argument get()', () => {
    const tools: ToolSourceLike = {
      get: (name, _scope, _toolSet) => (name === 'echo_test' ? definition : undefined),
    }
    expect(outputSchemaOf(tools, 'echo_test', { session: {} }, { names: [] })).toEqual({ type: 'string' })
  })

  it('reads output.schema through the newer two-argument get()', () => {
    const tools: ToolSourceLike = { get: name => (name === 'echo_test' ? definition : undefined) }
    expect(outputSchemaOf(tools, 'echo_test')).toEqual({ type: 'string' })
  })

  it('returns undefined for an unknown tool or an undeclared output', () => {
    const tools: ToolSourceLike = {
      get: name => (name === 'inherited' ? { ...schemaEntry } : undefined),
    }
    expect(outputSchemaOf(tools, 'missing')).toBeUndefined()
    expect(outputSchemaOf(tools, 'inherited')).toBeUndefined()
  })
})

describe('hasTool', () => {
  it('reports membership through get()', () => {
    const tools: ToolSourceLike = { get: name => (name === 'echo_test' ? definition : undefined) }
    expect(hasTool(tools, 'echo_test')).toBe(true)
    expect(hasTool(tools, 'missing')).toBe(false)
  })

  it('reports absence when the seam exposes no get()', () => {
    expect(hasTool({}, 'echo_test')).toBe(false)
  })
})
