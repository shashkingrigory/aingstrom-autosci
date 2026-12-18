import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyForm } from '../src/artifacts.js'

test('Literature accepts DOI identifiers as stable citation keys', async () => {
  const papers = ['10.1234/Article.1', '10.1234/article.2', 'local-source'].map(id => ({
    id, url: `https://doi.org/${id}`, title: 'Source title', excerpt: 'Exact excerpt', findings: 'A finding',
  }))
  const firstUrl = papers[0].url
  papers[0].entities = [
    { kind: 'concept', name: 'Grounded', quote: 'Exact excerpt' },
    { kind: 'concept', name: 'Paraphrase', quote: 'Something else' },
  ]
  await verifyForm('literature', { papers }, {}, {})
  assert.match(papers[0].id, /^doi-[a-f0-9]{24}$/)
  assert.equal(papers[0].url, firstUrl)
  assert.equal(papers[2].id, 'local-source')
  assert.deepEqual(papers[0].entities.map(entity => entity.name), ['Grounded'])
  const duplicate = { ...papers[0], id: 'doi:10.1234/article.1', url: 'https://example.org/copy' }
  await assert.rejects(verifyForm('literature', { papers: [...papers, duplicate] }, {}, {}), /distinct sources/)
})
