import { z } from "zod";

export const laneSchema = z.enum([
  "queued",
  "working",
  "waiting",
  "review",
  "blocked",
  "done",
]);
export type Lane = z.infer<typeof laneSchema>;
export const LANES: readonly Lane[] = [
  "queued",
  "working",
  "waiting",
  "review",
  "blocked",
  "done",
];

export type RuntimeState =
  | "created"
  | "active"
  | "idle"
  | "failed"
  | "archived"
  | "deleted";
export type PullRequestState =
  | "none"
  | "draft"
  | "open"
  | "merged"
  | "closed_unmerged"
  | "unavailable";
export type TransitionSource = "runtime" | "pull_request" | "agent" | "human";
export type DataHealth = "fresh" | "stale" | "unavailable";

export interface Transition {
  status: Lane;
  source: TransitionSource;
  reason: string | null;
}

export interface PullRequestSnapshot {
  environmentId: string;
  number: number | null;
  title: string | null;
  url: string | null;
  state: PullRequestState;
  isDraft: boolean;
  health: DataHealth;
  fetchedAt: number;
  lastError: string | null;
}

export interface CardProjection {
  threadId: string;
  projectId: string;
  environmentId: string | null;
  title: string;
  providerId: string | null;
  runtimeState: RuntimeState;
  effectiveStatus: Lane;
  transitionSource: TransitionSource;
  transitionReason: string | null;
  rank: number;
  threadUpdatedAt: number;
  pullRequest: PullRequestSnapshot | null;
}

export interface BoardProject {
  id: string;
  name: string;
}

export interface BoardSnapshot {
  revision: number;
  generatedAt: number;
  health: DataHealth;
  projects: BoardProject[];
  cards: CardProjection[];
}
