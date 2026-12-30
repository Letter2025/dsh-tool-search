import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * The manifest fields the dsh install-time compatibility gate reads.
 * `engines.dsh` wins over every peer range; peers are only consulted when it is
 * absent (`packages/boot/app-boot/src/plugin-compatibility.ts`).
 */
type Manifest = {
  readonly engines?: { readonly dsh?: string }
  readonly peerDependencies?: Readonly<Record<string, string>>
}

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Manifest

/** A parsed `x.y.z[-prerelease]` version. */
interface Parsed {
  readonly core: readonly [number, number, number]
  readonly pre: readonly string[]
}

/**
 * Parse a version, or return undefined when it is not `x.y.z[-pre]`.
 * @param version - the version text.
 * @returns its numeric core and prerelease identifiers.
 */
function parseVersion(version: string): Parsed | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version)
  if (match === null) return undefined
  const [, major, minor, patch, pre] = match
  return {
    core: [Number(major), Number(minor), Number(patch)],
    pre: pre === undefined ? [] : pre.split('.'),
  }
}

/**
 * Precedence of two versions under semver §11.4: core first, then a release
 * outranks any prerelease, then identifiers left to right (numeric < alphanumeric,
 * numeric compared numerically, alphanumeric lexically, longer list wins).
 * @param left - first version.
 * @param right - second version.
 * @returns negative, zero, or positive as `left` is older, equal, or newer.
 */
function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) throw new Error(`not a version: ${left} / ${right}`)
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  const depth = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < depth; index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const difference = Number(x) - Number(y)
      if (difference !== 0) return difference
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/**
 * Whether a version falls inside a `^` union such as the manifest's ranges.
 * Every alternative the plugin declares is a caret range, and the gate satisfies
 * with `{ includePrerelease: true }`, so the only bound that matters is caret
 * semantics: `^0.y.z-pre` stops below `0.(y+1).0-0`, which excludes prereleases
 * of the next minor as node-semver does.
 * @param version - the harness version under test.
 * @param range - a ` || `-joined list of caret ranges.
 * @returns whether any alternative accepts the version.
 */
function satisfiesCarets(version: string, range: string): boolean {
  return range.split(' || ').some((alternative) => {
    const match = /^\^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(alternative.trim())
    if (match === null) throw new Error(`not a caret range: ${alternative}`)
    const [, major, minor, patch, pre] = match
    const lower = `${major}.${minor}.${patch}${pre === undefined ? '' : `-${pre}`}`
    const upper = major === '0' ? `0.${Number(minor) + 1}.0-0` : `${Number(major) + 1}.0.0-0`
    return compareVersions(version, lower) >= 0 && compareVersions(version, upper) < 0
  })
}

describe('install-time compatibility declaration', () => {
  it('declares engines.dsh instead of relying on the peer ranges', () => {
    // The renamed PTC package has no 0.3 line, so a peer range for it can never
    // satisfy a 0.3.0 host. `engines.dsh` is the field the gate honours, and a
    // missing one sends the gate through every peer — including that stale name.
    expect(typeof manifest.engines?.dsh).toBe('string')
  })

  it('accepts the harness lines the plugin supports', () => {
    const range = manifest.engines?.dsh ?? ''
    expect(satisfiesCarets('0.4.0-rc.1', range)).toBe(true)
    expect(satisfiesCarets('0.4.0-rc.2', range)).toBe(true)
    expect(satisfiesCarets('0.4.0-alpha.1', range)).toBe(true)
    expect(satisfiesCarets('0.3.0-rc.4', range)).toBe(true)
    expect(satisfiesCarets('0.3.0-rc.3', range)).toBe(true)
    expect(satisfiesCarets('0.3.0-rc.2', range)).toBe(true)
    expect(satisfiesCarets('0.3.0-rc.1', range)).toBe(true)
    expect(satisfiesCarets('0.2.2-rc.5', range)).toBe(true)
    expect(satisfiesCarets('0.2.1-rc.4', range)).toBe(true)
  })

  it('rejects a harness older than the first supported line', () => {
    const range = manifest.engines?.dsh ?? ''
    expect(satisfiesCarets('0.2.1-rc.2', range)).toBe(false)
    expect(satisfiesCarets('0.2.0', range)).toBe(false)
    expect(satisfiesCarets('0.5.0-rc.1', range)).toBe(false)
  })

  it('keeps the renamed PTC package out of the 0.3 claim', () => {
    // `@deepseek-ai/dsh-tool-executor-ptc` was renamed to `-tool-registry-ptc`
    // in 0.3.0, so a 0.3 range under the old name would be a false promise.
    const stale = manifest.peerDependencies?.['@deepseek-ai/dsh-tool-executor-ptc'] ?? ''
    expect(stale).not.toBe('')
    expect(stale).not.toContain('0.3.')
    expect(stale).not.toContain('0.4.')
  })
})
