# Task Progress

An agent-reported progress bar for OpenChamber's Work Status panel.

The agent calls a `task_progress` tool with a whole-task percentage. The bar
refreshes every 5 seconds and moves **backward** when new work appears (a bug, a
failing test, a missed requirement), so the drop is visible instead of hidden.

## How it works

| Part | File | Does |
|---|---|---|
| Status section | `package.json` (`contributes.statusSection.source`) | App draws the section and polls `GET /status` every 5 s |
| Local service | `service/main.js` | Answers `/health` and `/status` from the state file; publishes the agent instruction (`keepRunning`, so it starts with OpenChamber) |
| OpenCode plugin | `plugin/index.js` | Adds the `task_progress` tool, the only writer of the state file |

State lives outside the package at
`${TASK_PROGRESS_HOME:-~/.local/state/openchamber-task-progress}/state.json`.
Writes are atomic (temp file + rename). Up to 64 sessions are kept.

## The instruction

A tool description alone does not survive a long task: the agent reads it once
and forgets. So the service also sends `instructions.set` (scope `null`, every
session) as soon as it starts, through OpenChamber's instruction channel
(`contributes.instructions: true`). Every agent reads, in its prompt:

> Task progress: the user watches the Task Progress bar in Work Status. For
> every multi-step task, call the task_progress tool when the task starts
> (percent 0-10), after each significant step ..., lower it when new work
> appears (30 -> 27) ..., set 100 only when the work is verified done.

The text lives on the server, so it survives restarts without the service
running. If the host refuses (capability not granted yet) the service logs
`instructions.set refused` and retries at most once every 30 seconds; the bar
keeps working regardless.

## The tool

`task_progress({ percent, label?, note? })`

- `percent` — whole task, 0–100. Lower it when new work appears.
- `label` — short task name, kept stable across calls. Changing it starts a new
  task (the high-water mark resets).
- `note` — one line on what happened or what is left; shown under the bar.

The section shows the bar, the percentage, a `↓ from N%` badge while below the
high-water mark, and the note with how long ago it was reported.

## Reset

Delete the state directory. The bar returns to its empty state:```bash
rm -rf ~/.local/state/openchamber-task-progress
```

## Removing it

The instruction is stored by OpenChamber, not in this folder. Removing the
extension should drop it with the extension (not verified by me). If agents
still mention `task_progress` afterwards, a one-line `instructions.set` with
empty text clears it.
