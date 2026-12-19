import { internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import { recordAnalyticsEvent } from "./amendAnalytics";
import { slugPart, workspaceSlug } from "./amendBackendUtils";
import { demoWorkspace } from "./amendDemoData";
import type { CreateFeedbackArgs } from "./amendFeedbackTypes";
import type { SourceLink } from "./amendTypes";
import { resolvePublicScope } from "./amendSeed";
import type { DashboardAuthUser } from "./amendWorkspace";
import { getWritableDashboardProject } from "./amendWorkspace";
import { authComponent } from "./auth";

export async function createFeedbackHandler(ctx: MutationCtx, args: CreateFeedbackArgs) {
  const now = Date.now();
  const normalizedWorkspaceSlug = workspaceSlug(args.workspaceSlug);
  // The portal sends a project slug — resolve it so new feedback lands on that
  // project (and its workspace), not a non-existent workspace.
  const { project: portalProject, workspace } = await resolvePublicScope(
    ctx,
    normalizedWorkspaceSlug,
  );
  const project =
    portalProject ?? (await getWritableDashboardProject(ctx, workspace._id, args.projectSlug));
  const settings = workspace.portalSettings ?? demoWorkspace.portalSettings;
  if (settings.feedbackMode === "closed") {
    throw new Error("Portal feedback is closed for this workspace");
  }
  const authUser = (await authComponent.safeGetAuthUser(ctx)) as DashboardAuthUser | null;
  if (settings.feedbackMode === "authenticated" && !authUser) {
    throw new Error("Portal feedback requires authentication for this workspace");
  }
  let stableKey = `feedback-${now}-${slugPart(args.title)}`;
  if (args.importKey !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(args.importKey)) throw new Error("Invalid feedback import key");
    // Both the REST route and public mutation accept caller-supplied keys. Bind them
    // to the actual row so a different submission cannot reserve the same identity.
    const row = JSON.stringify([
      args.importKey,
      args.title,
      args.body,
      args.authorName,
      args.authorEmail,
      args.labels,
      args.sourceUrl,
    ]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(row));
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    stableKey = `feedback-import-${project?._id ?? "workspace"}-${fingerprint}`;
    // Read the key in the creation transaction, before any votes, jobs or triage writes.
    const existing = await ctx.db
      .query("feedbackItems")
      .withIndex("by_workspace_and_stableKey", (q) =>
        q.eq("workspaceId", workspace._id).eq("stableKey", stableKey),
      )
      .unique();
    if (existing) {
      const review = await ctx.db
        .query("reviewItems")
        .withIndex("by_workspace_and_stableKey", (q) =>
          q.eq("workspaceId", workspace._id).eq("stableKey", `review-${stableKey}`),
        )
        .unique();
      const notification = await ctx.db
        .query("notifications")
        .withIndex("by_workspace_and_stableKey", (q) =>
          q.eq("workspaceId", workspace._id).eq("stableKey", `notification-${stableKey}`),
        )
        .unique();
      return {
        feedbackId: existing._id,
        reviewItemId: review?._id,
        notificationId: notification?._id,
        stableKey,
      };
    }
  }
  const sourceLink = feedbackSourceLink(args, workspace.slug, stableKey, now);

  const feedbackId = await ctx.db.insert("feedbackItems", {
    workspaceId: workspace._id,
    ...(project ? { projectId: project._id } : {}),
    stableKey,
    title: args.title,
    body: args.body,
    authorName: args.authorName ?? "Anonymous",
    source: sourceLink.provider === "github" ? "github_issue" : "portal",
    status: "new",
    sentiment: "neutral",
    votes: 1,
    labels: args.labels ?? [],
    linkedRoadmapItemIds: [],
    linkedChangelogEntryIds: [],
    sourceEventIds: [],
    sourceLinks: [sourceLink],
    createdAt: now,
    updatedAt: now,
    ...(args.authorEmail ? { authorEmail: args.authorEmail } : {}),
  });

  // Record the creator as the first voter (votes starts at 1 above). Without this
  // interaction the vote dedup can't see them, so the same person could upvote
  // again from the dashboard or the portal and inflate the count.
  const creatorId = authUser?.userId ?? authUser?.user?.id ?? authUser?._id;
  const creatorEmail = args.authorEmail ?? authUser?.user?.email;
  if (creatorId || creatorEmail) {
    await ctx.db.insert("feedbackInteractions", {
      workspaceId: workspace._id,
      ...(project ? { projectId: project._id } : {}),
      feedbackItemId: feedbackId,
      feedbackKey: stableKey,
      kind: "vote",
      source: "portal",
      createdAt: now,
      ...(creatorId ? { externalUserId: creatorId } : {}),
      ...(creatorEmail ? { email: creatorEmail } : {}),
    });
  }

  const reviewItemId = await ctx.db.insert("reviewItems", {
    workspaceId: workspace._id,
    ...(project ? { projectId: project._id } : {}),
    stableKey: `review-${stableKey}`,
    kind: "feedback",
    status: "needs_review",
    title: `Triage feedback: ${args.title}`,
    summary: args.body,
    targetKey: stableKey,
    sourceLinks: [sourceLink],
    comments: [],
    requestedBy: args.authorName ?? "Portal",
    createdAt: now,
    updatedAt: now,
  });

  const notificationId = await ctx.db.insert("notifications", {
    workspaceId: workspace._id,
    ...(project ? { projectId: project._id } : {}),
    stableKey: `notification-${stableKey}`,
    title: "New feedback needs triage",
    body: args.title,
    channel: "in_app",
    audience: "reviewers",
    status: "queued",
    priority: "normal",
    relatedKind: "feedback",
    relatedKey: stableKey,
    sourceLinks: [sourceLink],
    createdAt: now,
    updatedAt: now,
  });

  await ctx.scheduler.runAfter(0, internal.pipeline.processEvent, {
    workspaceId: workspace._id,
    externalId: sourceLink.externalId,
    text: args.body,
    title: args.title,
    author: args.authorName ?? args.authorEmail ?? "Anonymous",
    url: sourceLink.url,
    provider: sourceLink.provider,
    labels: args.labels ?? [],
    email: args.authorEmail,
  });

  await recordAnalyticsEvent(ctx, {
    workspaceId: workspace._id,
    workspaceSlug: normalizedWorkspaceSlug,
    event: "feedback_submitted",
    metadata: {
      authorEmail: args.authorEmail,
      feedbackId,
      notificationId,
      reviewItemId,
      stableKey,
      title: args.title,
    },
    source: sourceLink.provider === "github" ? "rest" : "portal",
  });

  return {
    feedbackId,
    reviewItemId,
    notificationId,
    stableKey,
  };
}

function feedbackSourceLink(
  args: CreateFeedbackArgs,
  workspaceSlug: string,
  stableKey: string,
  observedAt: number,
): SourceLink {
  return {
    provider: args.sourceUrl?.includes("github.com") ? "github" : "portal",
    kind: args.sourceUrl?.includes("github.com") ? "issue" : "portal_feedback",
    externalId: `portal:${stableKey}`,
    title: args.title,
    url: args.sourceUrl ?? `https://amend.sh/${workspaceSlug}/feedback/${stableKey}`,
    state: "open",
    observedAt,
  };
}
