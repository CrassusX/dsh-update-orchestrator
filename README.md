# dsh-update-orchestrator

A Host-only DeepSeek Harness plugin that runs one guarded maintenance pass over
the current profile and reports exactly what happened.

## Flow

1. **Market gate** — the installed `dshmarket` must be present, readable and versioned. If not, the run aborts (`aborted-market`) and nothing is changed.
2. **Plugin updates** — every updatable registry bundle is checked with the official plugin manager and updated **serially**, verifying the on-disk version after each. A single failure is recorded and the remaining plugins still run.
3. **DSH check** — the running DSH version is compared with the newest npm release. A pending release is reported as `update-pending` (the host updater/operator applies it).
4. **Restart** — reached only when no plugin failed. Desktop shells own their lifecycle and are reported as `restart-unavailable`; other hosts require `allowRestart: true` and use the market's guarded restart endpoint, acknowledging only its HTTP 202 + boot id.

Only one run is allowed at a time (in-process + disk lock); concurrent calls get `ALREADY_RUNNING`. The last report persists across restarts.

## Use

- Agent tool `dsh_update_orchestrator`: `action: "run"` or `"status"`.
- `GET /dsh-update-orchestrator/last` and `POST /dsh-update-orchestrator/run` (normal DSH session auth).

## Config

| Field | Default | Meaning |
|---|---|---|
| `allowRestart` | `false` | Permit the restart step. Keep false on Desktop-hosted profiles. |
| `updateDsh` | `true` | Check the DSH version before restarting. |
| `stateDir` | `~/.dsh/updates/orchestrator` | Where the lock and `last-report.json` live. |
| `lockStaleMs` | `600000` | Stale-lock threshold. |

## Install

```sh
dsh plugin --profile <profile> add github:CrassusX/dsh-update-orchestrator
```

See [docs/DETAIL.md](docs/DETAIL.md) for behavior details and limitations.
