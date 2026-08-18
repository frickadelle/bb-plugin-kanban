import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { laneSchema } from "./domain";

const dataHealthSchema = z.enum(["fresh", "stale", "unavailable"]);
const runtimeStateSchema = z.enum([
  "created",
  "active",
  "idle",
  "failed",
  "archived",
  "deleted",
]);
const transitionSourceSchema = z.enum([
  "runtime",
  "pull_request",
  "agent",
  "human",
]);
const pullRequestStateSchema = z.enum([
  "none",
  "draft",
  "open",
  "merged",
  "closed_unmerged",
  "unavailable",
]);

const boardProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
}).strict();

const pullRequestSnapshotSchema = z.object({
  environmentId: z.string().min(1),
  number: z.number().int().nullable(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  state: pullRequestStateSchema,
  isDraft: z.boolean(),
  health: dataHealthSchema,
  fetchedAt: z.number(),
  lastError: z.string().nullable(),
}).strict();

const cardProjectionSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  environmentId: z.string().min(1).nullable(),
  title: z.string().min(1),
  providerId: z.string().nullable(),
  runtimeState: runtimeStateSchema,
  effectiveStatus: laneSchema,
  transitionSource: transitionSourceSchema,
  transitionReason: z.string().nullable(),
  rank: z.number().int(),
  threadUpdatedAt: z.number(),
  pullRequest: pullRequestSnapshotSchema.nullable(),
}).strict();

const boardSnapshotSchema = z.object({
  revision: z.number().int().nonnegative(),
  generatedAt: z.number(),
  health: dataHealthSchema,
  projects: z.array(boardProjectSchema),
  cards: z.array(cardProjectionSchema),
}).strict();

export const rpcContract = defineRpcContract({
  getBoard: {
    input: z.object({
      projectId: z.string().min(1).optional(),
      attentionOnly: z.boolean().optional(),
      query: z.string().max(200).optional(),
    }).strict(),
    output: boardSnapshotSchema,
  },
  moveCard: {
    input: z.object({
      threadId: z.string().min(1),
      status: laneSchema,
      beforeThreadId: z.string().min(1).nullable().optional(),
    }).strict(),
    output: z.object({
      revision: z.number().int().nonnegative(),
    }).strict(),
  },
  refreshBoard: {
    input: z.null(),
    output: z.object({
      revision: z.number().int().nonnegative(),
    }).strict(),
  },
});
