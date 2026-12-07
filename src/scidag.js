import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { validate } from './artifacts.js'

const templates = {
  ideation: new URL('../dags/ideation-debate.json', import.meta.url),
  experiment: new URL('../dags/experiment-variations.json', import.meta.url),
  rebuttal: new URL('../dags/rebuttal-ensemble.json', import.meta.url),
}
const instructions = {
  gene: 'Generate one distinct, testable candidate grounded in the supplied evidence.',
  deba: 'Critique the upstream candidates. Raise concrete objections and respond to earlier objections if present.',
  vari: 'Analyze the assigned variation or review angle independently. Describe its implications and report any blockers.',
  ens: 'Synthesize the independent proposals and disagreements. Retain all unresolved blockers and cite their origin.',
}
const listOfText = { type: 'array', items: { type: 'string' } }
export const operatorSchema = {
  type: 'object',
  properties: {
    proposal: { type: 'string' }, blockers: listOfText, evidenceIds: listOfText,
  },
  required: ['proposal', 'blockers', 'evidenceIds'],
  additionalProperties: false,
}

export function orderTemplate(spec) {
  if (!Array.isArray(spec.nodes) || !spec.nodes.length || spec.nodes.length > 8) {
    throw new Error('Invalid SciDAG template size')
  }
  const nodes = new Map()
  for (const node of spec.nodes) {
    if (!/^[a-z][a-z0-9-]*$/.test(node.id) || node.id === 'context' ||
        !Object.hasOwn(instructions, node.op) || nodes.has(node.id) ||
        !Array.isArray(node.from) || !node.from.length || new Set(node.from).size !== node.from.length) {
      throw new Error('Invalid SciDAG node')
    }
    if (node.op === 'vari') {
      if (!Array.isArray(node.angles) || !node.angles.length || node.angles.length > 4 ||
          node.angles.some(angle => typeof angle !== 'string' || !angle.trim())) {
        throw new Error('SciDAG variation angles are invalid')
      }
    } else if (['gene', 'deba'].includes(node.op) &&
        (!Number.isInteger(node.count) || node.count < 1 || node.count > 4)) {
      throw new Error('SciDAG operator count is invalid')
    }
    nodes.set(node.id, node)
  }
  if (!nodes.has(spec.output)) throw new Error('SciDAG output is missing')
  const visited = new Set(['context'])
  const visiting = new Set()
  const order = []
  function visit(id) {
    if (visited.has(id)) return
    if (visiting.has(id) || !nodes.has(id)) throw new Error('SciDAG cycle or unknown dependency')
    visiting.add(id)
    const node = nodes.get(id)
    node.from.forEach(visit)
    visiting.delete(id)
    visited.add(id)
    order.push(node)
  }
  visit(spec.output)
  if (order.length !== nodes.size) throw new Error('SciDAG contains nodes disconnected from the output')
  return order
}

export async function executeDAG(spec, context, { invoke, signal, trace }) {
  const order = orderTemplate(spec)
  const runId = randomUUID()
  const results = new Map([['context', context]])
  const evidenceIds = new Set([
    ...(context.active.literature?.papers ?? []).map(paper => paper.id),
    ...(context.longTermEvidence ?? []).map(item => item.evidence_id),
  ])
  for (const node of order) {
    const inputs = Object.fromEntries(node.from.map(id => [id, results.get(id)]))
    const variants = node.angles ?? Array.from({ length: node.count ?? 1 }, (_, i) => i + 1)
    const outputs = []
    for (const variant of variants) {
      signal?.throwIfAborted()
      const fields = { dagId: spec.id, version: spec.version, runId, node: node.id, operator: node.op, variant }
      await trace('trace', 'dag_node_started', fields)
      const started = performance.now()
      try {
        const output = await invoke(node.op, instructions[node.op], operatorSchema, {
          stage: spec.stage, evidenceIds: [...evidenceIds], variant, inputs,
          ...(node.op === 'deba' ? { earlierRounds: outputs } : {}),
        })
        signal?.throwIfAborted()
        validate(operatorSchema, output, 'operator result')
        if (output.proposal.length > 3000 ||
            output.blockers.some(item => item.length > 300) ||
            output.evidenceIds.some(id => !evidenceIds.has(id))) throw new Error('Invalid SciDAG evidence or output')
        outputs.push(output)
      } catch (error) {
        await trace('failure', 'dag_node_failed', { ...fields, elapsedMs: Math.round(performance.now() - started) })
        throw error
      }
      await trace('trace', 'dag_node_completed', { ...fields, elapsedMs: Math.round(performance.now() - started) })
    }
    results.set(node.id, outputs)
  }
  return {
    template: spec.id, version: spec.version, runId, proposals: results.get(spec.output),
    blockers: [...new Set(order.flatMap(node => results.get(node.id).flatMap(output => output.blockers)))],
  }
}

export async function stageTemplate(stage, genome) {
  const template = templates[stage]
  if (!template) return undefined
  const bundled = JSON.parse(await readFile(template, 'utf8'))
  const spec = genome?.dags?.[stage] ?? bundled
  if (spec.stage !== stage || spec.id !== bundled.id) throw new Error('SciDAG template identity mismatch')
  return spec
}

export async function runStageDAG(context, options) {
  const spec = await stageTemplate(context.stage, options.genome)
  return spec ? executeDAG(spec, context, options) : undefined
}
