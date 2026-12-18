# Aingstrom AutoSci

Research workflows from [PKU-DAIR AutoSci](https://github.com/PKU-DAIR/AutoSci) adapted to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The bundle includes SciMem, SciFlow, an optional long-term knowledge graph, SciDAG and SciEvolve. It follows the [AutoSci paper](https://arxiv.org/abs/2605.31468) and the upstream [arxiv-v1 snapshot](https://github.com/PKU-DAIR/AutoSci/tree/arxiv-v1). See the MIT [license](LICENSE).

## Install

The Web profile of DeepSeek Harness `0.2.2-rc.5` is the reference runtime. Local development requires Node.js 22.19+ and the DSH CLI. From the root of this repository:

```powershell
npm pack
dsh plugin --profile web add file:./aingstrom-autosci-0.3.1.tgz
dsh web
```

For a different DSH profile use its name in the install command and launch that profile. The bundle declares its own `cordis.patch.yml`.

To update DSH Desktop, build the new tarball with `npm pack`, run `dsh plugin --profile desktop add file:./aingstrom-autosci-0.3.1.tgz`, then fully exit and reopen Desktop. Your workspace data stays in its project folder.

## OpenRouter

In DSH **Settings → Models**, configure OpenRouter and select a model that supports tool calls. AutoSci child agents inherit the session model. Store the key in the provider's local DSH credential store outside the research workspace. If your DSH provider is configured for environment authentication, it can also use `OPENROUTER_API_KEY`. Prefer the local DSH credential store on profiles that run experiment shell tools.

The repository and bundle contain no credentials. AutoSci does not read provider keys. Keep research data in a separate project directory. AutoSci state and experiments stay under `.autosci/`; add that directory to Git ignore rules if the research workspace is itself a Git repository.

## First run in DSH Desktop

1. Create a dedicated, writable local folder for the experiment. On Windows, one example is `%LOCALAPPDATA%\AutoSci\bm25-rrf`. Choose a folder outside the plugin checkout and OneDrive. If a synced folder fails with a Windows sandbox access error, start with a local folder.
2. In DSH Desktop, use **Workspaces → Add workspace** and select that folder. Open a session in it, choose the **AutoSci** preset and **Workspace Write**, then select a tool-capable OpenRouter model. DeepSeek V4.1 Flash was used for the BM25/RRF test.
3. Submit each line below as a separate command in the DSH chat. Run `init` once per folder.

```text
/autosci init Compare BM25 and reciprocal rank fusion on a small synthetic retrieval benchmark. Measure Recall@5 and report limitations.
/autosci run --background
/autosci status
```

`run --background` replies with `Background run started` in **Chat**. Keep DSH open while it runs. Submit `/autosci status` again to see the latest saved stage, accepted artifact count, last failure and background outcome. `done` means Rebuttal cleared the manuscript. A request for revision sends SciFlow back to an earlier stage.

Use `/autosci stop` to stop the background run. To resume, run `/autosci run --background` again in the same workspace. AutoSci resumes from its saved stage. Combine `--background` with `--dag` to enable SciDAG.

Submit human review comments with `/autosci feedback <comments>` and run again. Without supplied comments, Rebuttal performs a simulated review.

Literature agents use DSH web tools. If the profile exposes HTTP fetch without a search provider, the prompts direct them to the public Crossref endpoint. Experiments use DSH's normal filesystem and shell tools in a fresh attempt directory. Use a profile with sandboxing enabled and keep its approval rules in force. A run pauses if model/tool execution, validation, or the step budget prevents completion.

## Literature review only

In an initialized workspace, run `/autosci literature` to review the project question or pass a different question for this review:

```text
/autosci literature What do published benchmarks report about BM25 and Reciprocal Rank Fusion?
```

AutoSci returns the sources, links, findings and independent Trust Guard verdict in Chat. It stores accepted reviews under `literatureReviews` in `.autosci/vault/active_memory.json`. Blocked candidates go into quarantine. The command leaves the project question and the current SciFlow stage in place.

## Stage 1

- SciFlow runs Literature, Ideation, Experiment, Writing and Rebuttal as fresh DSH child sessions. Code owns the stage transitions and targeted revisions.
- Trust Guard validates form and file evidence before an independent child reviews support and consistency. `Warn` admits a candidate with findings. `Block` quarantines it outside the accepted working set. The peer-review agent at Rebuttal is separate from this write gate.
- Active Memory, accepted history, quarantined candidates and reviews are saved in `.autosci/vault/active_memory.json`. `traces.jsonl` and `failures.jsonl` record metadata about progress and outcomes. Experiment code and machine-readable results stay in `.autosci/experiments/`.
## Stage 2 · Long-term research memory

The optional Python service uses one LadybugDB file and one database owner per tenant. Each token maps to its tenant on the server. Run the service locally with Python 3.11–3.15. Use a directory accessible only to your OS account for service data and credentials. Each DSH process uses the credential of the tenant it serves.

In PowerShell, from the repository root:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install './service/ltkg[vector]'
$ltkg = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Aingstrom\AutoSci'
$map = Join-Path $ltkg 'tenant-credentials.json'
$token = Join-Path $ltkg 'local.token'
.\.venv\Scripts\autosci-ltkg.exe add-tenant --tenant local --credentials $map --token-file $token
.\.venv\Scripts\autosci-ltkg.exe serve --credentials $map --data-dir (Join-Path $ltkg 'databases') --embeddings
```

Create the tenant once. In a separate terminal, point DSH to the credential file:

```powershell
$ltkg = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Aingstrom\AutoSci'
$env:AUTOSCI_LTKG_TOKEN_FILE = Join-Path $ltkg 'local.token'
dsh web
```

The default endpoint is `http://127.0.0.1:8765`. Set `AUTOSCI_LTKG_URL` for another loopback port. The service uses a `LadybugPropertyGraphStore` adapter with the AutoSci schema and a LlamaIndex retriever that ranks graph evidence by terms and, with `--embeddings`, local multilingual vectors. The first model initialization downloads model weights. Vectors are stored in the tenant database and ranked exactly for the local workload. Start without `--embeddings` for graph and term retrieval. Resync prior projects after enabling embeddings.

On Windows, if Ladybug reports a native DLL load error, set `AUTOSCI_LTKG_DLL_DIR` in the service terminal to the directory containing OpenSSL 3's `libssl-3-x64.dll` and `libcrypto-3-x64.dll`. A regular Git for Windows installation may provide them in `C:\Program Files\Git\mingw64\bin`.

Start or resume project A to publish its accepted active evidence. Run `/autosci sync` to publish an existing project or retry a pending sync. Open a separate directory for project B and start a related question using the same tenant. SciFlow retrieves evidence from other projects with source URLs and project IDs. A revision replaces the project's prior active evidence, and old snapshots cannot overwrite newer ones. When the service is temporarily unavailable, SciFlow continues with Active Memory and reports the failure on return.

## Stage 2 · SciDAG

Use `/autosci run --dag` to enable the versioned templates for Ideation, Experiment and Rebuttal. Each operator invocation runs as a fresh DSH child with the parent session's model. The runner resolves dependencies, validates grounds for cited evidence and logs node outcomes and elapsed times. The stage agent receives proposals and unresolved blockers, then produces the regular stage artifact for Form validation and independent Content review. Run without `--dag` for the shorter path.

## Stage 3 · SciEvolve

Upgrade both the DSH bundle and the Python service to 0.3.0. Restart the service with its existing data directory and credential map. SciEvolve adds tables to each tenant's existing database on demand.

| Command | Reviewed draft |
| --- | --- |
| `/autosci dream` | Proposed associations and untested hypotheses grounded in current cited evidence from at least two synchronized projects. |
| `/autosci forge [stage]` | A reusable SciFlow procedure supplement based on stage-level failure and warning counts. |
| `/autosci morph [stage]` | A validated, bounded revision of a SciDAG template for Ideation, Experiment or Rebuttal. |

1. Run a research project and invoke a skill above. DSH uses its selected model for both the proposer and a separate reviewer. A blocked proposal cannot become a draft.
2. Use `/autosci inspect <draft-id>` to see the proposal and review. Run `/autosci apply <draft-id>` to activate it for the next run. Concurrent drafts based on a superseded version require regeneration.
3. Use `/autosci history` to inspect recent activation and rollback events. Use `/autosci rollback` to restore the parent snapshot. The graph checks Dream evidence fingerprints again at application and omits leads whose supporting evidence later changes.
4. Use `/autosci monitor` to compare the active version and its parent. Reports group by stage, model, bundle version and DAG mode. A fall in artifact acceptance greater than 10 percentage points is flagged after at least five measured samples per version in that group. Warnings, revisions and operator failures remain visible as separate counters. The flag is advisory. Sync pending reports with `/autosci sync`.

Each DSH run reads one version at startup. The tenant database stores its drafts, immutable snapshots and audit events. Model proposals can update procedure text, graph insights and DAG structure. The packaged code, tool permissions, Trust Guard checks and shared templates stay under repository control. If the evolution service is unavailable, the run reports its fallback to the bundled genome.

Run `npm test` for the credential-free pipeline checks.
