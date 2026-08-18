# Kanban

Operator guide for the BB Kanban plugin.

## What it does

The plugin projects eligible BB threads into six lanes:

1. `queued`
2. `working`
3. `waiting`
4. `review`
5. `blocked`
6. `done`

Each card represents one visible, non-archived thread in a standard BB project. The board adds pull-request freshness, native thread navigation, human lane movement, and an agent tool for explicit status changes.

## Installation

Local install from this plugin directory:

```bash
npm install
bb plugin install . --yes
```

This checkout is installed locally as plugin `kanban`. After rebuilding source changes, run `bb plugin reload kanban`, or use `bb plugin dev` during development.

## Development

Common local commands from `bb-plugin-kanban/`:

```bash
bb plugin types
bb plugin dev
npm run typecheck
npm test
npm run build
```

Use `bb plugin types` after BB SDK changes. Use `bb plugin types --check` in verification or CI to confirm the generated SDK types are still synchronized.

## Lane precedence

Automatic placement is status-first and deterministic:

- Runtime `active` always becomes `working`.
- Runtime `failed` always becomes `blocked`.
- Runtime `idle` with PR `merged` becomes `done`.
- Runtime `idle` with PR `open` or `draft` becomes `review`.
- Runtime `idle` with PR `closed_unmerged` becomes `blocked`.
- Runtime `idle` with no PR becomes `waiting`.
- Runtime `created` with no PR becomes `queued`.
- PR data `unavailable` preserves the current lane and records the reason `Pull request data unavailable`.

Human and agent transitions update the current lane, but later reconciliation still reapplies the automatic rules above when newer BB runtime or PR state arrives.

## Human movement

Humans can move cards in the UI with:

- drag and drop;
- keyboard drag sensors;
- explicit `Move left` and `Move right` buttons.

Movement persists through the `moveCard` RPC and keeps within-lane ordering through `beforeThreadId` when dropping before another card. Thread open and PR open interactions are isolated from movement RPCs.

## `kanban_transition`

Agents in standard projects receive the `kanban_transition` tool with guidance to use it when a thread is blocked, waiting for user input, ready for review, or complete without a merged PR.

Rules:

- it can transition only the calling BB thread;
- it does not move other cards;
- it accepts a required `status` and optional `reason`;
- it fails if the current thread is not present on the active board.

## Inclusion scope

Included:

- standard BB projects;
- visible threads;
- non-archived threads;
- non-deleted threads.

Excluded:

- personal projects;
- hidden threads;
- archived threads;
- deleted threads.

One card maps to one active eligible thread.

## PR freshness

Each card carries pull-request metadata when an environment PR can be resolved.

- `fresh`: PR lookup succeeded recently.
- `stale`: lookup failed, but an older PR snapshot is retained.
- `unavailable`: lookup failed and no prior PR snapshot exists.

The toolbar summarizes freshness as `PR data fresh`, `PR data stale`, or `PR data degraded`. PR URLs must be valid `http` or `https` links.

## Filters and board status

The panel supports:

- project filtering;
- `Needs attention` filtering for `review` and `blocked`;
- search across title, project data, and provider.

The toolbar also surfaces:

- realtime connection state: `Connecting`, `Connected`, or `Reconnecting`;
- snapshot freshness timestamp;
- manual refresh.

If the first snapshot fails, the panel shows a retryable error state. If filters match nothing, the panel shows an empty-state message instead of blank columns.

## Verification

Release checks from `bb-plugin-kanban/`:

```bash
bb plugin types --check
npm run typecheck
npm test
npm run build
```

## Status and logs

Useful BB commands after a controller installs the plugin:

```bash
bb plugin list --json
bb plugin logs kanban -n 100
```

The plugin registers:

- a nav panel app named `Kanban`;
- a background reconcile service named `reconcile`;
- an agent tool named `kanban_transition`.

## Reload

After source changes, a controller can reload the installed plugin with:

```bash
bb plugin reload kanban
```

Reload should preserve persisted ordering and allow the reconciler to recover current BB state.

## Troubleshooting

- `bb plugin types --check` fails: run `bb plugin types`, review SDK drift, and re-run checks.
- The board shows `PR data degraded`: PR lookup failed; the board keeps cards and preserves stale state when possible.
- A card is missing: confirm the thread is in a standard project and is visible, not archived, and not deleted.
- A card snaps back after movement: the move RPC failed or newer reconciliation state won the race and replaced the optimistic snapshot.
- The board is empty after filters: clear project, attention, or search constraints.
- The toolbar shows `Reconnecting`: wait for automatic refetch after the realtime connection returns.
