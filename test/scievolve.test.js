import assert from 'node:assert/strict'
import test from 'node:test'
import { proposeEvolution, summarizeSignals } from '../src/scievolve.js'
import { stageTemplate } from '../src/scidag.js'

test('stage metrics use durable actions and exclude operator failures from artifact counters', () => {
  const result = summarizeSignals([
    { stage: 'writing', action: 'artifact_accepted', verdict: 'Warn' },
    { stage: 'writing', action: 'content_blocked' },
    { stage: 'experiment', action: 'dag_node_failed' },
    { stage: 'experiment', action: 'execution' },
  ])
  assert.equal(result.writing.warnings, 1)
  assert.equal(result.writing.blocked, 1)
  assert.equal(result.experiment.execution, 1)
  assert.equal(result.experiment.dag_failed, 1)
})

test('Forge saves an independently reviewed draft without disclosing project text', async () => {
  const calls = []
  const knowledge = {
    active: () => ({ version: 'base', protocols: {} }),
    monitor: () => ({ cohorts: [] }),
    createDraft: proposal => proposal,
  }
  const options = { skill: 'forge', selected: 'writing', state: { problem: 'private data', events: [] }, knowledge }
  const draft = await proposeEvolution({
    ...options,
    invoke(role, _instruction, _schema, context) {
      calls.push(role)
      assert.doesNotMatch(JSON.stringify(context), /private data/)
      return role === 'forge' ? { summary: 'Improve citations', protocol: 'Confirm each citation.' } : { verdict: 'Pass', findings: [] }
    },
  })
  assert.deepEqual(calls, ['forge', 'evolve-review'])
  assert.equal(draft.stage, 'writing')
  assert.equal(draft.base, 'base')
  await assert.rejects(proposeEvolution({
    ...options, knowledge: { ...knowledge, createDraft: () => assert.fail('Save blocked draft') },
    invoke: role => role === 'forge' ? { summary: 'x', protocol: 'x' } : { verdict: 'Block', findings: ['x'] },
  }), /blocked/)
})

test('active genome overrides a matching DAG only', async () => {
  const bundled = await stageTemplate('ideation')
  const alternate = { ...bundled, version: 2 }
  assert.equal(await stageTemplate('ideation', { dags: { ideation: alternate } }), alternate)
  await assert.rejects(stageTemplate('ideation', { dags: { ideation: { ...alternate, id: 'other' } } }), /identity/)
})
