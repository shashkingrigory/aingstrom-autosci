import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runLiteratureCommand } from './dsh.js'
import { initialize } from './sciflow.js'

export const name = 'autosci-staging-literature'
export const inject = ['tools', 'subagents', 'workingDirectory']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'autosci_staging_literature',
    description: 'Run the queued Aingstrom literature review with independent Trust Guard.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    async execute(_args, { agent, signal }) {
      if (!agent) throw new Error('AutoSci staging requires a DSH session')
      const workspace = await ctx.workingDirectory.ensure(agent, signal)
      const { question } = JSON.parse(await readFile(join(workspace, 'request.json'), 'utf8'))
      await initialize(workspace, question)
      const result = await runLiteratureCommand(ctx, agent, workspace, '', signal)
      if (result.kind !== 'success') throw new Error(result.text)
      return result.text
    },
  }))
}
