import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { laneSchema } from "./src/domain";
import { BoardRepository } from "./src/repository";
import { createReconciler } from "./src/reconciler";
import { rpcContract } from "./src/rpc-contract";
import { createBbDataSource } from "./src/server-adapter";

export { rpcContract } from "./src/rpc-contract";

const BOARD_CHANGED_CHANNEL = "board.changed";
const RECONCILE_SERVICE_NAME = "reconcile";
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const KANBAN_TOOL_NAME = "kanban_transition";
const MISSING_CARD_MESSAGE = "This thread is not present on the active Kanban board.";
const MISSING_TOOL_CONTEXT_MESSAGE =
  "This tool can only transition its current BB thread.";
const KANBAN_TOOL_INSTRUCTIONS =
  "Use kanban_transition when blocked, waiting for user input, ready for review, or complete without a merged PR.";

const kanbanToolParameters = z.object({
  status: laneSchema,
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();

export default async function plugin(bb: BbPluginApi) {
  const repository = new BoardRepository(bb);
  const source = createBbDataSource(bb.sdk);
  const reconciler = createReconciler({
    source,
    repository,
    publishChanged: (payload) => bb.realtime.publish(BOARD_CHANGED_CHANNEL, payload),
  });

  bb.rpc.register(rpcContract, {
    getBoard: (filters) => repository.getBoard(filters),
    moveCard: async ({ threadId, status, beforeThreadId }) => {
      assertCardPresent(repository, threadId);

      const startingRevision = repository.getRevision();
      await repository.applyTransition(
        threadId,
        { status, source: "human", reason: null },
        beforeThreadId ?? undefined,
      );

      return {
        revision: publishIfRevisionChanged(bb, repository, startingRevision),
      };
    },
    refreshBoard: async () => ({
      revision: await reconciler.reconcileAll(),
    }),
  });

  registerEventHandlers(bb, repository, reconciler);

  bb.background.service(RECONCILE_SERVICE_NAME, {
    async start(signal) {
      while (!signal.aborted) {
        try {
          await reconciler.reconcileAll();
        } catch (error) {
          bb.log.error(
            `reconcile service iteration failed: ${toErrorMessage(error)}`,
          );
        }

        if (signal.aborted) {
          return;
        }

        await waitForAbort(RECONCILE_INTERVAL_MS, signal);
      }
    },
  });

  bb.agents.registerTool({
    name: KANBAN_TOOL_NAME,
    description: "Transition the current BB thread on the Kanban board.",
    instructions: KANBAN_TOOL_INSTRUCTIONS,
    parameters: kanbanToolParameters,
    async execute({ status, reason }, ctx) {
      if (!ctx.threadId) {
        throw new Error(MISSING_TOOL_CONTEXT_MESSAGE);
      }

      assertCardPresent(repository, ctx.threadId);

      const startingRevision = repository.getRevision();
      await repository.applyTransition(ctx.threadId, {
        status,
        source: "agent",
        reason: reason ?? null,
      });

      const revision = publishIfRevisionChanged(bb, repository, startingRevision);
      return `Moved ${ctx.threadId} to ${status}. Revision ${revision}.`;
    },
  });

  bb.agents.configure((context) => {
    const isStandardProject =
      context.project.kind === "standard" && context.project.id.trim().length > 0;

    if (!isStandardProject) {
      return { tools: [], skills: [] };
    }

    return {
      tools: [KANBAN_TOOL_NAME],
      skills: [],
      instructions: KANBAN_TOOL_INSTRUCTIONS,
    };
  });
}

function registerEventHandlers(
  bb: BbPluginApi,
  repository: BoardRepository,
  reconciler: ReturnType<typeof createReconciler>,
) {
  for (const eventName of [
    "thread.created",
    "thread.active",
    "thread.idle",
    "thread.failed",
  ] as const) {
    bb.events.on(eventName, ({ thread }) => {
      runDetached(
        bb,
        `${eventName} reconciliation`,
        async () => {
          await reconciler.reconcileThread(thread.id);
        },
      );
    });
  }

  for (const eventName of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(eventName, ({ thread }) => {
      runDetached(
        bb,
        `${eventName} removal`,
        async () => {
          const startingRevision = repository.getRevision();
          await repository.removeCard(thread.id);
          publishIfRevisionChanged(bb, repository, startingRevision);
        },
      );
    });
  }
}

function assertCardPresent(repository: BoardRepository, threadId: string) {
  const card = repository.getBoard({}).cards.find((entry) => entry.threadId === threadId);
  if (!card) {
    throw new Error(MISSING_CARD_MESSAGE);
  }
}

function publishIfRevisionChanged(
  bb: BbPluginApi,
  repository: BoardRepository,
  startingRevision: number,
) {
  const revision = repository.getRevision();
  if (revision !== startingRevision) {
    bb.realtime.publish(BOARD_CHANGED_CHANNEL, { revision });
  }
  return revision;
}

function runDetached(
  bb: BbPluginApi,
  label: string,
  work: () => Promise<void>,
) {
  void Promise.resolve()
    .then(work)
    .catch((error) => {
      bb.log.error(`${label} failed: ${toErrorMessage(error)}`);
    });
}

function waitForAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function toErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
