import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { child, runLiteratureCommand } from './dsh.js'
import { guardSchema, schemas, validate } from './artifacts.js'
import { initialize, runResearch, status } from './sciflow.js'
import { guardInstructions, instructions } from './prompts.js'

export const name = 'autosci-staging-literature'
export const inject = ['tools', 'subagents', 'workingDirectory']

const string = { type: 'string' }
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const answerSchema = object({
  claims: { type: 'array', items: object({ text: string, sourceId: string, quote: string }) },
})

async function answerLibrary(ctx, agent, workspace, question, evidence, signal) {
  const phase = { workspace, signal }
  const input = { question, evidence }
  const answer = await child(ctx, agent, 'library-answer', 'autosci',
    'Answer in the language of the question using only the supplied evidence. Each claim must be directly supported by one exact, contiguous quote from that source. Return an empty claims list if the evidence cannot answer the question. Use sourceId values from evidence. Omit URLs, DOI strings and citation markup from claim text because the application adds them.',
    answerSchema, input, phase)
  validate(answerSchema, answer)
  const sources = new Map(evidence.map(source => [source.id, source]))
  const claims = answer.claims.map(({ text, sourceId, quote }) => {
    const source = sources.get(sourceId)
    if (!source?.text.includes(quote) || /https?:\/\/|\b10\.\d{4,9}\//i.test(text)) {
      throw new Error('Unverified library citation')
    }
    return { text, quote, title: source.title, url: source.url }
  })
  if (!claims.length) return { claims }
  const guard = await child(ctx, agent, 'library-guard', 'autosci',
    'Independently verify that each claim follows from its exact quoted source and answers the question. Block unsupported claims or unsupported extrapolation. Do not fetch outside sources. Report what you checked.',
    guardSchema, { ...input, claims }, phase)
  validate(guardSchema, guard)
  if (guard.verdict === 'Block') return { claims: [], guard }
  return { claims, guard }
}

async function benchmarkArtifact(benchmark, phase) {
  const { summary, details, code } = benchmark
  const { queries, encoder, rrf_k: k, development_scores: tuning } = details
  if (details.seed !== 42 || details.development_documents !== 80 || details.test_documents !== 40 ||
      details.test_queries !== 40 || details.relevant_per_query !== 1 || queries.length !== 40 ||
      new Set(queries.map(row => row.relevant_document)).size !== 40) throw new Error('Invalid benchmark design')
  const baseline = queries.filter(row => row.bm25_rank <= 5).length / queries.length
  const proposed = queries.filter(row => row.rrf_rank <= 5).length / queries.length
  if (summary.baselineValue !== baseline || summary.proposedValue !== proposed ||
      queries.some(row => row.recall_difference !== Number(row.rrf_rank <= 5) - Number(row.bm25_rank <= 5))) {
    throw new Error('Inconsistent benchmark metrics')
  }
  await writeFile(join(phase.experimentDir, 'benchmark.py'), code, { flag: 'wx' })
  await writeFile(join(phase.experimentDir, 'results.json'), JSON.stringify(summary), { flag: 'wx' })
  await writeFile(join(phase.experimentDir, 'details.json'), JSON.stringify(details), { flag: 'wx' })
  return {
    ...summary,
    methodology: `Descriptive synthetic software pilot only. Seed 42 generated a 120-document fixture of 20 topics crossed with six intents. Seeded shuffling produced disjoint 80-document development and 40-document evaluation partitions. One synthetic query and its single known relevant document are paired in each test row. Ranking searches its own partition. BM25 k1=1.2 and b=0.75. The quantized multilingual dense encoder was ${encoder}. RRF selected k=${k} from development scores ${JSON.stringify(tuning)} and froze it for the evaluation. The difference is ${(proposed - baseline).toFixed(4)} on this fixture. No significance, equivalence, generalization or mechanism is asserted. Synthetic template topics, query wording and labels can favor either retriever. The paired rows contain known relevant-document ranks and signed recall differences for all queries: ${JSON.stringify(queries)}`,
    reproduction: 'Build deploy/experiment/Dockerfile with its bundled FastEmbed model and run python benchmark.py in that image.',
    codePath: phase.experimentPrefix + 'benchmark.py',
    resultsPath: phase.experimentPrefix + 'results.json',
  }
}

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'autosci_staging_literature',
    description: 'Run the queued Aingstrom research request with independent Trust Guard.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    async execute(_args, { agent, signal }) {
      if (!agent) throw new Error('AutoSci staging requires a DSH session')
      const workspace = await ctx.workingDirectory.ensure(agent, signal)
      const request = JSON.parse(await readFile(join(workspace, 'request.json'), 'utf8'))
      const { question, kind, evidence, resume } = request
      if (kind === 'library') {
        const answer = await answerLibrary(ctx, agent, workspace, question, evidence, signal)
        await writeFile(join(workspace, 'answer.json'), JSON.stringify(answer), { flag: 'wx' })
        return 'Library answer saved.'
      }
      if (kind === 'flow') {
        const state = resume ? await status(workspace) : await initialize(workspace, question)
        const stage = state.stage
        if (stage !== request.stage || stage === 'done') return 'SciFlow step is already settled.'
        if (stage === 'experiment' && !request.benchmark) return 'SciFlow is paused before Experiment.'
        const preset = stage === 'literature' ? 'autosci-literature' : 'autosci'
        const outcome = await runResearch(workspace, {
          signal, maxSteps: 1,
          produce: (context, phase) => stage === 'experiment'
            ? benchmarkArtifact(request.benchmark, phase)
            : child(ctx, agent, stage, preset, instructions[stage], schemas[stage], context, phase),
          review: (context, phase) => child(ctx, agent, 'trust-guard',
            ['literature', 'writing', 'rebuttal'].includes(stage) ? 'autosci-literature' : preset,
            guardInstructions, guardSchema, context, phase),
        })
        return `SciFlow checkpoint: ${outcome.state.stage} (${outcome.stop}).`
      }
      await initialize(workspace, question)
      const result = await runLiteratureCommand(ctx, agent, workspace, '', signal)
      if (result.kind !== 'success') throw new Error(result.text)
      return result.text
    },
  }))
}
