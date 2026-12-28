import { afterEach, describe, expect, it, vi } from 'vitest'
import { keywordSearch, rerank, searchCatalog } from '../src/matcher.ts'
import type { CatalogEntry, RerankMatcherConfig } from '../src/types.ts'

const MATCHER: RerankMatcherConfig = { endpoint: 'https://example.test/rerank', apiKey: 'sk-test', model: 'reranker', topN: 5 }

const entries: CatalogEntry[] = [
  { name: 'git_status', description: 'shows git status', parameters: { type: 'object', properties: {} }, group: 'git' },
  { name: 'web_search', description: 'searches the web', parameters: { type: 'object', properties: {} }, group: 'web' },
  { name: 'send_mail', description: 'sends an email', parameters: { type: 'object', properties: {} }, group: undefined },
]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('rerank', () => {
  it('posts the rerank request and returns sorted hits', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.4 }] }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const hits = await rerank(MATCHER, 'send an email', ['a', 'b', 'c'], 5000)
    expect(hits).toEqual([{ index: 2, score: 0.9 }, { index: 0, score: 0.4 }])

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(MATCHER.endpoint)
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-test' })
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'reranker', query: 'send an email', documents: ['a', 'b', 'c'], top_n: 5 })
  })

  it('forwards the optional instruction', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await rerank({ ...MATCHER, instruction: 'match the requested action' }, 'q', ['a'], 5000)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({ instruction: 'match the requested action' })
  })

  it('returns empty hits for no documents', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await rerank(MATCHER, 'q', [], 5000)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws on a non-ok response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'denied' }))
    await expect(rerank(MATCHER, 'q', ['a'], 5000)).rejects.toThrow(/rerank HTTP 401/)
  })

  it('drops hits with missing indexes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ relevance_score: 1 }] }),
    }))
    expect(await rerank(MATCHER, 'q', ['a'], 5000)).toEqual([])
  })

  it('rejects a malformed rerank response without a results array', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: null }),
    }))
    await expect(rerank(MATCHER, 'q', ['a'], 5000)).rejects.toThrow(/malformed rerank response/)
  })

  it('drops non-integer indexes and non-finite scores', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { index: 1.5, relevance_score: 1 },
          { index: '2', relevance_score: 1 },
          { index: 2, relevance_score: 'bad' },
          { index: 0, relevance_score: 0.5 },
        ],
      }),
    }))
    expect(await rerank(MATCHER, 'q', ['a', 'b', 'c'], 5000)).toEqual([{ index: 0, score: 0.5 }])
  })
})

describe('searchCatalog', () => {
  it('maps ranked hits back onto catalog entries, capped at limit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ index: 2, relevance_score: 0.95 }, { index: 1, relevance_score: 0.8 }, { index: 0, relevance_score: 0.7 }] }),
    }))
    const matches = await searchCatalog(MATCHER, 'send mail', entries, 2, 5000)
    expect(matches).toHaveLength(2)
    expect(matches[0]).toMatchObject({ name: 'send_mail', group: undefined, score: 0.95 })
    expect(matches[1]).toMatchObject({ name: 'web_search', score: 0.8 })
  })

  it('returns [] for an empty catalog', async () => {
    expect(await searchCatalog(MATCHER, 'q', [], 5, 5000)).toEqual([])
  })

  it('keeps the first entry per tool name when the catalog repeats a name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.8 }] }),
    }))
    const duplicates: CatalogEntry[] = [
      { ...entries[0]!, description: 'first copy' },
      { ...entries[0]!, description: 'second copy' },
    ]
    const matches = await searchCatalog(MATCHER, 'git', duplicates, 5, 5000)
    expect(matches).toHaveLength(1)
    expect(matches[0]).toMatchObject({ name: 'git_status', description: 'first copy' })
  })
})

describe('keywordSearch', () => {
  it('ranks exact name matches above name substrings and descriptions', () => {
    const matches = keywordSearch('git_status', entries, 10)
    expect(matches[0]?.name).toBe('git_status')
    expect(matches[0]?.score).toBeGreaterThan(100)
  })

  it('matches name tokens and description tokens, capped at limit', () => {
    const matches = keywordSearch('send email', entries, 1)
    expect(matches).toHaveLength(1)
    expect(matches[0]?.name).toBe('send_mail')
  })

  it('returns no matches for unrelated queries', () => {
    expect(keywordSearch('zzz nothing here', entries, 10)).toEqual([])
  })

  it('returns [] for an empty catalog', () => {
    expect(keywordSearch('q', [], 5)).toEqual([])
  })

  it('matches Chinese queries through synonyms and group names', () => {
    const localized: CatalogEntry[] = [
      { name: 'take_screenshot', description: 'capture the screen', parameters: {}, group: 'ui' },
      { name: 'repo_sync', description: 'sync the git tree', parameters: {}, group: 'git' },
      { name: 'track_issue', description: 'track a bug', parameters: {}, group: 'project' },
    ]
    expect(keywordSearch('截图', localized, 10).map(match => match.name)).toContain('take_screenshot')
    expect(keywordSearch('仓库', localized, 10).map(match => match.name)).toContain('repo_sync')
    expect(keywordSearch('问题', localized, 10).map(match => match.name)).toContain('track_issue')
  })

  it('scores a group-name match above a description-only match', () => {
    const graded: CatalogEntry[] = [
      { name: 'deploy_tool', description: 'ships releases', parameters: {}, group: 'release' },
      { name: 'misc_tool', description: 'mentions deploy in prose', parameters: {}, group: 'other' },
    ]
    const matches = keywordSearch('deploy', graded, 10)
    expect(matches.map(match => match.name)).toEqual(['deploy_tool', 'misc_tool'])
  })
})
