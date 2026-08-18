import type { CardProjection, PullRequestSnapshot, Transition } from "./domain";
import { deriveAutomaticTransition } from "./transitions";
import { BoardRepository } from "./repository";
import type { BoardDataSource, SourcePullRequest, SourceThread } from "./server-adapter";

interface ReconcilerOptions {
  source: BoardDataSource;
  repository: BoardRepository;
  publishChanged: (payload: { revision: number }) => void;
  concurrency?: number;
  now?: () => number;
}

interface PullRequestResolution {
  state: "none" | "fresh" | "unavailable";
  snapshot?: SourcePullRequest;
  error?: string;
}

export function createReconciler(options: ReconcilerOptions) {
  const source = options.source;
  const repository = options.repository;
  const publishChanged = options.publishChanged;
  const concurrency = options.concurrency ?? 4;
  const now = options.now ?? Date.now;
  const threadLocks = new Map<string, Promise<number>>();
  const environmentRefreshes = new Map<string, Promise<number>>();

  return {
    reconcileAll: () => publishAfterRevisionChange(() => reconcileAll()),
    reconcileThread: (threadId: string) =>
      serializeThread(threadId, () => publishAfterRevisionChange(() => reconcileThread(threadId))),
    refreshEnvironment: (environmentId: string) => {
      const inFlight = environmentRefreshes.get(environmentId);
      if (inFlight) {
        return inFlight;
      }

      const run = publishAfterRevisionChange(() => refreshEnvironment(environmentId)).finally(() => {
        if (environmentRefreshes.get(environmentId) === run) {
          environmentRefreshes.delete(environmentId);
        }
      });
      environmentRefreshes.set(environmentId, run);
      return run;
    },
  };

  async function reconcileAll(): Promise<number> {
    const seenAt = now();
    const seenThreadIds: string[] = [];

    try {
      const projects = await source.listProjects();
      await repository.replaceProjects(projects, seenAt);

      const eligibleThreads: SourceThread[] = [];
      for (const project of projects) {
        const threads = await source.listThreads(project.id);
        for (const thread of threads) {
          if (!thread.visible || thread.archived) {
            continue;
          }
          eligibleThreads.push(thread);
          seenThreadIds.push(thread.id);
        }
      }

      for (const thread of eligibleThreads) {
        const currentCard = getCard(thread.id);
        await repository.upsertCard(buildUpsertCard(thread, currentCard));
      }

      const prResolutions = await resolvePullRequests(
        eligibleThreads
          .map((thread) => thread.environmentId)
          .filter((environmentId): environmentId is string => environmentId !== null),
      );

      for (const thread of eligibleThreads) {
        await applyThreadTransition(thread, prResolutions.get(thread.environmentId ?? "") ?? { state: "none" });
      }

      await repository.completeFullReconcile(seenThreadIds, now());
      return repository.getRevision();
    } catch (error) {
      const message = toErrorMessage(error);
      await repository.recordReconcileFailure(message);
      throw error;
    }
  }

  async function reconcileThread(threadId: string): Promise<number> {
    let thread: SourceThread | null;
    try {
      thread = await source.getThread(threadId);
      if (thread && !(await source.isProjectEligible(thread.projectId))) {
        thread = null;
      }
    } catch (error) {
      const message = toErrorMessage(error);
      await repository.recordReconcileFailure(message);
      throw error;
    }

    if (!thread || thread.archived || !thread.visible) {
      await repository.removeCard(threadId);
      return repository.getRevision();
    }

    const currentCard = getCard(threadId);
    await repository.upsertCard(buildUpsertCard(thread, currentCard));

    const resolution = thread.environmentId === null
      ? { state: "none" as const }
      : await resolvePullRequest(thread.environmentId);

    await applyThreadTransition(thread, resolution);
    return repository.getRevision();
  }

  async function refreshEnvironment(environmentId: string): Promise<number> {
    const resolution = await resolvePullRequest(environmentId);
    const cards = repository
      .getBoard({})
      .cards.filter((card) => card.environmentId === environmentId);

    for (const card of cards) {
      await applyCardTransition(card, resolution);
    }

    return repository.getRevision();
  }

  async function resolvePullRequests(environmentIds: readonly string[]) {
    const uniqueEnvironmentIds = [...new Set(environmentIds)];
    const resolutions = new Map<string, PullRequestResolution>();

    await runWithConcurrency(uniqueEnvironmentIds, concurrency, async (environmentId) => {
      resolutions.set(environmentId, await resolvePullRequest(environmentId));
    });

    return resolutions;
  }

  async function resolvePullRequest(environmentId: string): Promise<PullRequestResolution> {
    try {
      const pullRequest = await source.getPullRequest(environmentId);
      if (pullRequest === null) {
        await persistNoPullRequest(environmentId);
        return { state: "none" };
      }

      validatePullRequestUrl(pullRequest.url);
      await repository.replacePullRequest({
        environmentId,
        number: pullRequest.number,
        title: pullRequest.title,
        url: pullRequest.url,
        state: pullRequest.state,
        isDraft: pullRequest.isDraft,
        health: "fresh",
        fetchedAt: now(),
      });
      return { state: "fresh", snapshot: pullRequest };
    } catch (error) {
      const message = toErrorMessage(error);
      const existing = getPullRequest(environmentId);
      await repository.markPullRequestUnhealthy(
        environmentId,
        existing ? "stale" : "unavailable",
        message,
      );
      return {
        state: "unavailable",
        error: message,
      };
    }
  }

  async function persistNoPullRequest(environmentId: string) {
    await repository.replacePullRequest({
      environmentId,
      number: 0,
      title: "",
      url: "",
      state: "none",
      isDraft: false,
      health: "fresh",
      fetchedAt: now(),
    });
  }

  async function applyThreadTransition(
    thread: SourceThread,
    resolution: PullRequestResolution,
  ) {
    const currentCard = getCard(thread.id);
    if (!currentCard) {
      return;
    }

    await applyAutomaticTransition(
      currentCard.threadId,
      thread.runtimeState,
      resolution,
      currentCard.effectiveStatus,
    );
  }

  async function applyCardTransition(card: CardProjection, resolution: PullRequestResolution) {
    await applyAutomaticTransition(
      card.threadId,
      card.runtimeState,
      resolution,
      card.effectiveStatus,
    );
  }

  async function applyAutomaticTransition(
    threadId: string,
    runtimeState: SourceThread["runtimeState"],
    resolution: PullRequestResolution,
    currentStatus: CardProjection["effectiveStatus"],
  ) {
    const transition = deriveTransition(runtimeState, resolution, currentStatus);
    await repository.applyTransition(threadId, transition);
  }

  function deriveTransition(
    runtimeState: SourceThread["runtimeState"],
    resolution: PullRequestResolution,
    currentStatus: CardProjection["effectiveStatus"],
  ): Transition {
    if (resolution.state === "unavailable") {
      return deriveAutomaticTransition({
        runtime: runtimeState,
        pullRequest: "unavailable",
        currentStatus,
      });
    }

    if (resolution.state === "none") {
      return deriveAutomaticTransition({
        runtime: runtimeState,
        pullRequest: "none",
      });
    }

    return deriveAutomaticTransition({
      runtime: runtimeState,
      pullRequest: resolution.snapshot!.state,
    });
  }

  function buildUpsertCard(thread: SourceThread, currentCard: CardProjection | null) {
    const fallback = deriveAutomaticTransition({
      runtime: thread.runtimeState,
      pullRequest: "none",
    });

    return {
      threadId: thread.id,
      projectId: thread.projectId,
      environmentId: thread.environmentId,
      title: thread.title,
      providerId: thread.providerId,
      runtimeState: thread.runtimeState,
      effectiveStatus: currentCard?.effectiveStatus ?? fallback.status,
      transitionSource: currentCard?.transitionSource ?? fallback.source,
      transitionReason: currentCard?.transitionReason ?? fallback.reason,
      threadUpdatedAt: thread.updatedAt,
    };
  }

  function getCard(threadId: string): CardProjection | null {
    return repository.getBoard({}).cards.find((card) => card.threadId === threadId) ?? null;
  }

  function getPullRequest(environmentId: string): PullRequestSnapshot | null {
    return (
      repository.getBoard({}).cards.find((card) => card.environmentId === environmentId)?.pullRequest ??
      null
    );
  }

  function serializeThread(threadId: string, work: () => Promise<number>) {
    const previous = threadLocks.get(threadId) ?? Promise.resolve(repository.getRevision());
    const run = previous.catch(() => repository.getRevision()).then(work);
    const tracked = run.finally(() => {
      if (threadLocks.get(threadId) === tracked) {
        threadLocks.delete(threadId);
      }
    });
    threadLocks.set(threadId, tracked);
    return tracked;
  }

  async function publishAfterRevisionChange(work: () => Promise<number>) {
    const startingRevision = repository.getRevision();
    try {
      const endingRevision = await work();
      if (endingRevision !== startingRevision) {
        publishChanged({ revision: endingRevision });
      }
      return endingRevision;
    } catch (error) {
      const endingRevision = repository.getRevision();
      if (endingRevision !== startingRevision) {
        publishChanged({ revision: endingRevision });
      }
      throw error;
    }
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
) {
  const executing = new Set<Promise<void>>();

  for (const item of items) {
    const promise = worker(item).finally(() => {
      executing.delete(promise);
    });
    executing.add(promise);

    if (executing.size >= concurrency) {
      await Promise.race(executing);
    }
  }

  await Promise.all(executing);
}

function validatePullRequestUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid pull request URL protocol: ${parsed.protocol}`);
  }
}

function toErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
