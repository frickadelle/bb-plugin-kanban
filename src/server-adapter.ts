import type { PullRequestState, RuntimeState } from "./domain";

const THREAD_PAGE_SIZE = 100;

export interface SourceProject {
  id: string;
  name: string;
}

export interface SourceThread {
  id: string;
  projectId: string;
  environmentId: string | null;
  title: string;
  providerId: string | null;
  runtimeState: RuntimeState;
  updatedAt: number;
  visible: boolean;
  archived: boolean;
}

export interface SourcePullRequest {
  environmentId: string;
  number: number;
  title: string;
  url: string;
  state: Exclude<PullRequestState, "none" | "unavailable">;
  isDraft: boolean;
}

export interface BoardDataSource {
  listProjects(): Promise<SourceProject[]>;
  isProjectEligible(projectId: string): Promise<boolean>;
  listThreads(projectId: string): Promise<SourceThread[]>;
  getThread(threadId: string): Promise<SourceThread | null>;
  getPullRequest(environmentId: string): Promise<SourcePullRequest | null>;
}

interface BbDataSourceSdk {
  projects: {
    list(): Promise<Array<{ id: string; kind: "personal" | "standard"; name: string }>>;
  };
  threads: {
    list(args: {
      projectId: string;
      includeHidden: boolean;
      archived: boolean;
      limit: number;
      offset: number;
    }): Promise<ThreadDto[]>;
    get(args: { threadId: string }): Promise<ThreadDto>;
  };
  environments: {
    pullRequest(args: { environmentId: string }): Promise<
      | { outcome: "absent" }
      | { outcome: "unavailable"; message: string }
      | {
          outcome: "available";
          pullRequest: {
            number: number;
            title: string;
            state: "merged" | "draft" | "open" | "closed";
            url: string;
          };
        }
    >;
  };
}

interface ThreadDto {
  id: string;
  projectId: string;
  environmentId: string | null;
  title: string | null;
  titleFallback?: string | null;
  providerId: string | null;
  updatedAt: number;
  visibility?: "visible" | "hidden";
  archivedAt?: number | null;
  deletedAt?: number | null;
  runtime?: { displayStatus: string };
  status?: string;
}

export function createBbDataSource(sdk: BbDataSourceSdk): BoardDataSource {
  return {
    async listProjects() {
      const projects = await sdk.projects.list();
      return projects
        .filter((project) => project.kind === "standard")
        .map((project) => ({
          id: project.id,
          name: project.name,
        }));
    },

    async isProjectEligible(projectId) {
      const projects = await sdk.projects.list();
      return projects.some((project) => project.id === projectId && project.kind === "standard");
    },

    async listThreads(projectId) {
      const threads: SourceThread[] = [];

      for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
        const page = await sdk.threads.list({
          projectId,
          includeHidden: false,
          archived: false,
          limit: THREAD_PAGE_SIZE,
          offset,
        });
        threads.push(...page.map(mapThread));

        if (page.length < THREAD_PAGE_SIZE) {
          break;
        }
      }

      return threads;
    },

    async getThread(threadId) {
      const thread = await sdk.threads.get({ threadId });
      return mapThread(thread);
    },

    async getPullRequest(environmentId) {
      const result = await sdk.environments.pullRequest({ environmentId });
      if (result.outcome === "absent") {
        return null;
      }

      if (result.outcome === "unavailable") {
        throw new Error(result.message);
      }

      return {
        environmentId,
        number: result.pullRequest.number,
        title: result.pullRequest.title,
        url: result.pullRequest.url,
        state: mapPullRequestState(result.pullRequest.state),
        isDraft: result.pullRequest.state === "draft",
      };
    },
  };
}

function mapThread(thread: {
  id: string;
  projectId: string;
  environmentId: string | null;
  title: string | null;
  titleFallback?: string | null;
  providerId: string | null;
  updatedAt: number;
  visibility?: "visible" | "hidden";
  archivedAt?: number | null;
  deletedAt?: number | null;
  runtime?: { displayStatus: string };
  status?: string;
}): SourceThread {
  return {
    id: thread.id,
    projectId: thread.projectId,
    environmentId: thread.environmentId,
    title: thread.title ?? thread.titleFallback ?? thread.id,
    providerId: thread.providerId,
    runtimeState: mapRuntimeState(thread.runtime?.displayStatus ?? thread.status),
    updatedAt: thread.updatedAt,
    visible: thread.visibility !== "hidden",
    archived: thread.archivedAt !== null && thread.archivedAt !== undefined
      ? true
      : thread.deletedAt !== null && thread.deletedAt !== undefined,
  };
}

function mapRuntimeState(status: string | undefined): RuntimeState {
  switch (status) {
    case "active":
      return "active";
    case "idle":
      return "idle";
    case "error":
      return "failed";
    case "starting":
    case "provisioning":
    case "stopping":
    case "host-reconnecting":
    case "waiting-for-host":
    default:
      return "created";
  }
}

function mapPullRequestState(
  state: "merged" | "draft" | "open" | "closed",
): Exclude<PullRequestState, "none" | "unavailable"> {
  switch (state) {
    case "merged":
      return "merged";
    case "draft":
      return "draft";
    case "open":
      return "open";
    case "closed":
      return "closed_unmerged";
  }
}
