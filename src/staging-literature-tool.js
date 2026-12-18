import { defineTool } from '@deepseek-ai/dsh-tools'
import { runLiteratureCommand } from './dsh.js'
import { initialize } from './sciflow.js'

export const name = 'autosci-staging-literature'
export const inject = ['tools', 'subagents', 'workingDirectory']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'autosci_staging_literature',
    description: 'Run the Aingstrom staging smoke test using AutoSci Literature and independent Trust Guard.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    async execute(_args, { agent, signal }) {
      if (!agent) throw new Error('AutoSci staging requires a DSH session')
      const workspace = await ctx.workingDirectory.ensure(agent, signal)
      await initialize(workspace, 'Find three scholarly sources on BM25 and Reciprocal Rank Fusion in information retrieval.')
      const result = await runLiteratureCommand(ctx, agent, workspace, '', signal)
      if (result.kind !== 'success') throw new Error(result.text)
      return result.text
    },
  }))
}
