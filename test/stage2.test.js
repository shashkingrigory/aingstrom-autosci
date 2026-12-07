import assert from 'node:assert/strict'
import test from 'node:test'
import { executeDAG, orderTemplate } from '../src/scidag.js'
import { knowledgeSnapshot } from '../src/long-term.js'

const branched = {
  id: 'fixture', version: 1, stage: 'rebuttal', output: 'merge',
  nodes: [
    { id: 'merge', op: 'ens', from: ['left', 'right'] },
    { id: 'right', op: 'vari', from: ['context'], angles: ['citations'] },
    { id: 'left', op: 'gene', from: ['context'], count: 2 },
  ],
}
const context = { active: { literature: { papers: [{ id: 'a' }] } } }

test('executes graph dependencies, keeps blockers and traces each child', async () => {
  const events = []
  const ops = []
  const result = await executeDAG(branched, context, {
    trace: (...args) => events.push(args),
    invoke(op, _instruction, _schema, input) {
      ops.push(op)
      if (op === 'ens') {
        assert.deepEqual(Object.keys(input.inputs), ['left', 'right'])
        assert.equal(input.inputs.left.length, 2)
        assert.equal(input.inputs.right.length, 1)
      }
      return { proposal: op, blockers: op === 'vari' ? ['Citations need review'] : [], evidenceIds: ['a'] }
    },
  })
  assert.deepEqual(ops, ['gene', 'gene', 'vari', 'ens'])
  assert.deepEqual(result.blockers, ['Citations need review'])
  assert.equal(events.length, 8)
})

test('rejects cycles and invented citations, retaining failure metadata', async () => {
  const cyclic = structuredClone(branched)
  cyclic.nodes[1].from = ['merge']
  assert.throws(() => orderTemplate(cyclic), /cycle/)
  const events = []
  await assert.rejects(executeDAG(branched, context, {
    trace: (...args) => events.push(args),
    invoke: () => ({ proposal: 'A proposal', blockers: [], evidenceIds: ['fake'] }),
  }), /evidence/)
  assert.equal(events[1][1], 'dag_node_failed')
})

test('exports the accepted current artifacts only', () => {
  const state = {
    problem: 'test', events: [{}], history: [{ artifact: { stale: true } }, { stage: 'literature', guard: { verdict: 'Warn' } }],
    quarantine: [{ artifact: { blocked: true } }], externalFeedback: ['private'],
    active: { literature: { papers: [{ id: 'a', title: 'A', url: 'https://example.org/a', excerpt: 'e', findings: 'f' }] } },
  }
  assert.deepEqual(Object.keys(knowledgeSnapshot(state)), ['title', 'revision', 'papers', 'artifacts'])
  assert.equal(knowledgeSnapshot(state).papers[0].trust, 'Warn')
  assert.doesNotMatch(JSON.stringify(knowledgeSnapshot(state)), /stale|blocked|private/)
})
