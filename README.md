# Aingstrom AutoSci

Research workflows from [PKU-DAIR AutoSci](https://github.com/PKU-DAIR/AutoSci) adapted to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). This bundle implements the first-stage core based on the [AutoSci paper](https://arxiv.org/abs/2605.31468) and the upstream [arxiv-v1 snapshot](https://github.com/PKU-DAIR/AutoSci/tree/arxiv-v1). See the MIT [license](LICENSE).

## Install

The Web profile of DeepSeek Harness `0.2.2-rc.5` is the reference runtime. Local development requires Node.js 22.19+ and the DSH CLI. From the root of this repository:

```powershell
npm pack
dsh plugin --profile web add file:./aingstrom-autosci-0.1.0.tgz
dsh web
```

For a different DSH profile use its name in the install command and launch that profile. The bundle declares its own `cordis.patch.yml`.

## OpenRouter

In DSH **Settings → Models**, configure OpenRouter and select a model that supports tool calls. AutoSci child agents inherit the session model. Store the key in the provider's local DSH credential store outside the research workspace. If your DSH provider is configured for environment authentication, it can also use `OPENROUTER_API_KEY`. Prefer the local DSH credential store on profiles that run experiment shell tools.

The repository and bundle contain no credentials. AutoSci does not read provider keys. Keep research data in a separate project directory. AutoSci state and experiments stay under `.autosci/`; add that directory to Git ignore rules if the research workspace is itself a Git repository.

## Start a project

1. Open an empty research directory in DSH and select **AutoSci** in the preset picker.
2. Run `/autosci init Compare BM25 and reciprocal rank fusion on a small synthetic retrieval benchmark.`
3. Run `/autosci run`. Use `/autosci status` to see the persisted stage, and rerun `/autosci run` to resume.
4. If you have comments from a human reviewer, submit them with `/autosci feedback <comments>` and run again. Without supplied comments, Rebuttal performs a simulated review.

Literature agents use DSH web tools. If the profile exposes HTTP fetch without a search provider, the prompts direct them to the public Crossref endpoint. Experiments use DSH's normal filesystem and shell tools in a fresh attempt directory. Use a profile with sandboxing enabled and keep its approval rules in force. A run pauses if model/tool execution, validation, or the step budget prevents completion.

## Stage 1

- SciFlow runs Literature, Ideation, Experiment, Writing and Rebuttal as fresh DSH child sessions. Code owns the stage transitions and targeted revisions.
- Trust Guard validates form and file evidence before an independent child reviews support and consistency. `Warn` admits a candidate with findings. `Block` quarantines it outside the accepted working set. The peer-review agent at Rebuttal is separate from this write gate.
- Active Memory, accepted history, quarantined candidates and reviews are saved in `.autosci/vault/active_memory.json`. `traces.jsonl` and `failures.jsonl` record metadata about progress and outcomes. Experiment code and machine-readable results stay in `.autosci/experiments/`.
- This release covers the core local lifecycle. The cross-project graph, SciDAG, SciEvolve and upstream's complete library of research skills are outside this stage.

Run `npm test` for the credential-free pipeline checks.
