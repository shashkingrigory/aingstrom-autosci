import { randomUUID } from 'node:crypto'
import { guardSchema, stages, validate } from './artifacts.js'
import { instructions } from './prompts.js'
import { orderTemplate, stageTemplate } from './scidag.js'

const string = { type: 'string' }
const array = items => ({ type: 'array', items })
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const node = object({
  id: string, op: { type: 'string', enum: ['gene', 'deba', 'vari', 'ens'] }, from: array(string),
})
node.properties.count = { type: 'number' }
node.properties.angles = array(string)

const schemas = {
  dream: object({ summary: string, insights: array(object({
    kind: { type: 'string', enum: ['association', 'hypothesis'] }, text: string, evidence_ids: array(string),
  })) }),
  forge: object({ summary: string, protocol: string }),
  morph: object({ summary: string, nodes: array(node), output: string }),
}

const requests = {
  dream: 'Propose evidence-grounded associations and explicitly untested hypotheses across at least two projects. Ground each insight in the supplied evidence IDs from distinct projects. A hypothesis is never a finding.',
  forge: 'Improve this SciFlow protocol using the supplied aggregate signals. Write a short reusable supplement covering input checks, stage procedure and evidence handoff. Keep the output artifact schema, model tool permissions, Trust Guard and allowed stage transitions intact. Do not include code, private project details or identifiers.',
  morph: 'Improve this SciDAG template. Use only the four supported operators and valid dependency IDs. For gene/deba supply count 1–4; for vari supply one to four angles; for ens supply neither. Keep the same stage and output contract, with up to eight nodes and sixteen child calls. Do not include private project details or instructions to run code or weaken checks.',
}

export const evolutionStages = ['ideation', 'experiment', 'rebuttal']
const counterKeys = ['accepted', 'warnings', 'blocked', 'form', 'content', 'execution', 'revisions', 'dag_failed', 'dag_completed']
const actions = new Map([
  ['artifact_accepted', 'accepted'], ['content_blocked', 'blocked'], ['form', 'form'],
  ['content', 'content'], ['execution', 'execution'], ['revision_requested', 'revisions'],
  ['dag_node_failed', 'dag_failed'], ['dag_node_completed', 'dag_completed'],
])

export function summarizeSignals(events) {
  const byStage = Object.fromEntries(stages.map(stage => [stage, Object.fromEntries(counterKeys.map(key => [key, 0]))]))
  for (const event of events) {
    const counter = actions.get(event.action)
    if (!counter || !Object.hasOwn(byStage, event.stage)) continue
    byStage[event.stage][counter]++
    if (counter === 'accepted' && event.verdict === 'Warn') byStage[event.stage].warnings++
  }
  return byStage
}

export function evolutionReports(events, audit) {
  return Object.entries(summarizeSignals(events))
    .filter(([, counters]) => Object.values(counters).some(Boolean))
    .map(([scope, counters]) => ({ ...audit, id: randomUUID(), scope, counters }))
}

function chooseStage(skill, selected, signals) {
  const allowed = skill === 'forge' ? stages : evolutionStages
  if (selected) {
    if (!allowed.includes(selected)) throw new Error(`Choose a stage: ${allowed.join(', ')}.`)
    return selected
  }
  const score = stage => {
    const s = signals[stage]
    return skill === 'forge'
      ? s.blocked + s.form + s.content + s.execution + s.warnings + s.revisions
      : s.dag_failed + s.revisions + s.dag_completed / 100
  }
  return allowed.toSorted((a, b) => score(b) - score(a))[0]
}

export async function proposeEvolution({ skill, selected, state, knowledge, invoke, signal }) {
  const genome = await knowledge.active(signal)
  const signals = summarizeSignals(state.events.slice(-1000))
  const stage = skill === 'dream' ? undefined : chooseStage(skill, selected, signals)
  const context = { stage, signals, cohorts: (await knowledge.monitor(signal)).cohorts }
  if (skill === 'dream') {
    context.stage = 'dream'
    context.longTermEvidence = await knowledge.search(null, state.problem.slice(0, 2000), signal, true)
    if (new Set(context.longTermEvidence.map(item => item.project_id)).size < 2) {
      throw new Error('Dream needs relevant evidence from at least two synchronized projects.')
    }
  } else if (skill === 'forge') {
    context.protocol = { bundled: instructions[stage], activeSupplement: genome.protocols[stage] ?? null }
  } else {
    context.template = await stageTemplate(stage, genome)
  }

  const candidate = await invoke(skill, requests[skill], schemas[skill], context)
  validate(schemas[skill], candidate, 'evolution candidate')
  let proposal
  if (skill === 'dream') {
    if (!candidate.insights.length || candidate.insights.length > 4) throw new Error('Dream requires one to four insights.')
    const sources = new Map(context.longTermEvidence.map(item => [item.evidence_id, item]))
    for (const insight of candidate.insights) {
      const references = insight.evidence_ids
      if (references.length < 2 || references.length > 6 || references.some(id => !sources.has(id)) ||
          new Set(references.map(id => sources.get(id).project_id)).size < 2) {
        throw new Error('Each Dream insight needs supplied evidence from two projects.')
      }
    }
    proposal = { insights: candidate.insights.map(insight => ({
      ...insight, evidence_hashes: Object.fromEntries(insight.evidence_ids.map(id => [id, sources.get(id).fingerprint])),
    })) }
  } else if (skill === 'forge') {
    proposal = { stage, protocol: candidate.protocol }
  } else {
    const template = { ...context.template, nodes: candidate.nodes, output: candidate.output }
    orderTemplate(template)
    proposal = { template }
  }
  const review = await invoke('evolve-review',
    'Independently review the SciEvolve draft against the supplied signals and sources. Block unsupported links, project-specific details in reusable protocols, weakened verification, changes to authority or permissions, and DAGs that no longer serve the stage. For Dream, verify the provenance and distinguish untested ideas from findings. Warn only for a non-blocking limitation and explain it. Use Pass when justified.',
    guardSchema, { ...context, target: skill, candidate: proposal })
  validate(guardSchema, review, 'evolution review')
  if (review.verdict === 'Block') throw new Error('SciEvolve review blocked this proposal.')
  return knowledge.createDraft({
    skill, base: genome.version, summary: candidate.summary, ...proposal,
    verdict: review.verdict, findings: review.findings,
  }, signal)
}
