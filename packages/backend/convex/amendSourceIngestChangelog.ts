import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { slugPart } from "./amendBackendUtils";
import type { IngestSourceEventArgs } from "./amendSourceIngestModel";
import type { SourceLink } from "./amendTypes";

export async function findShippedDraft(
  ctx: QueryCtx,
  event: Pick<Doc<"sourceEvents">, "_id" | "workspaceId" | "externalId" | "provider">,
) {
  const { _id, workspaceId, externalId, provider } = event;
  const lookup = (stableKey: string) =>
    ctx.db
      .query("changelogEntries")
      .withIndex("by_workspace_and_stableKey", (q) =>
        q.eq("workspaceId", workspaceId).eq("stableKey", stableKey),
      )
      .unique();
  const current = await lookup(`shipped-${_id}`);
  if (current) return current;

  // Old collisions overwrote draft links but left the original copy and review intact.
  const key = `source-${slugPart(externalId)}`;
  const legacy = await lookup(key);
  if (!legacy || legacy.sourceEventIds.length !== 1 || legacy.sourceEventIds[0] !== _id) {
    return null;
  }
  const matches = (links: SourceLink[]) =>
    links.length === 1 && links[0]?.externalId === externalId && links[0].provider === provider;
  if (!matches(legacy.sourceLinks)) return null;
  const review = await ctx.db
    .query("reviewItems")
    .withIndex("by_workspace_and_stableKey", (q) =>
      q.eq("workspaceId", workspaceId).eq("stableKey", `review-${key}`),
    )
    .unique();
  return review?.kind === "changelog" && review.targetKey === key && matches(review.sourceLinks)
    ? legacy
    : null;
}

export async function upsertChangelogDraft(
  ctx: MutationCtx,
  input: {
    args: IngestSourceEventArgs;
    existingChangelog: Doc<"changelogEntries"> | null;
    now: number;
    projectId?: Id<"projects">;
    sourceEventId: Id<"sourceEvents">;
    sourceLink: SourceLink;
    stableKey: string;
    workspaceId: Id<"workspaces">;
  },
) {
  const {
    args,
    existingChangelog,
    now,
    projectId,
    sourceEventId,
    sourceLink,
    stableKey,
    workspaceId,
  } = input;
  if (existingChangelog) {
    await ctx.db.patch(existingChangelog._id, {
      ...(projectId ? { projectId } : {}),
      sourceEventIds: [sourceEventId],
      sourceLinks: [sourceLink],
      updatedAt: now,
    });
    return existingChangelog._id;
  }

  return ctx.db.insert("changelogEntries", {
    workspaceId,
    ...(projectId ? { projectId } : {}),
    stableKey,
    title: args.title,
    summary: `Drafted from ${args.kind === "release" ? "GitHub release" : "merged pull request"} source evidence.`,
    body: `Amend detected shipped GitHub work and prepared this source-linked draft for review: ${args.title}`,
    status: "draft",
    category: "changed",
    tags: ["github", "auto-draft"],
    sourceEventIds: [sourceEventId],
    sourceLinks: [sourceLink],
    reviewerStatus: "needs_review",
    authorName: "Amend",
    createdAt: now,
    updatedAt: now,
  });
}

export async function ensureReviewItem(
  ctx: MutationCtx,
  input: {
    args: IngestSourceEventArgs;
    now: number;
    projectId?: Id<"projects">;
    sourceLink: SourceLink;
    stableKey: string;
    workspaceId: Id<"workspaces">;
  },
) {
  const { args, now, projectId, sourceLink, stableKey, workspaceId } = input;
  const reviewKey = `review-${stableKey}`;
  const existingReview = await ctx.db
    .query("reviewItems")
    .withIndex("by_workspace_and_stableKey", (q) =>
      q.eq("workspaceId", workspaceId).eq("stableKey", reviewKey),
    )
    .unique();

  if (existingReview) return existingReview._id;

  return ctx.db.insert("reviewItems", {
    workspaceId,
    ...(projectId ? { projectId } : {}),
    stableKey: reviewKey,
    kind: "changelog",
    status: "needs_review",
    title: `Review shipped update: ${args.title}`,
    summary: "GitHub shipped work created a source-linked changelog draft.",
    targetKey: stableKey,
    sourceLinks: [sourceLink],
    comments: [],
    requestedBy: "Amend",
    createdAt: now,
    updatedAt: now,
  });
}
