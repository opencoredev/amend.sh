import { expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";

import { internalMutation } from "../convex/_generated/server";
import { createFeedbackHandler } from "../convex/amendFeedbackCreateMutationHandler";
import { posthog } from "../convex/posthog";
import schema from "../convex/schema";

test("concurrent imports and retries write one set of triage records per payload", async () => {
  const t = convexTest(schema, {
    "./_generated/server.ts": () => import("../convex/_generated/server"),
    "./pipeline.ts": async () => ({
      processEvent: internalMutation({ handler: async () => null }),
    }),
  });
  const capture = spyOn(posthog, "capture").mockResolvedValue(undefined);
  try {
    await t.run(async ({ db }) => {
      await db.insert("workspaces", {
        slug: "acme",
        name: "Acme",
        visibility: "public",
        createdAt: 1,
        updatedAt: 1,
      });
    });
    const submit = (body: string) =>
      t.mutation((ctx) =>
        createFeedbackHandler(ctx, {
          workspaceSlug: "acme",
          title: "Export",
          body,
          authorEmail: "a@example.test",
          importKey: "a".repeat(64),
        }),
      );

    const [first, concurrent] = await Promise.all([submit("Please"), submit("Please")]);
    expect(concurrent).toEqual(first);
    expect(await submit("Please")).toEqual(first);
    const counts = () =>
      t.run(async ({ db }) => ({
        posts: (await db.query("feedbackItems").collect()).length,
        votes: (await db.query("feedbackInteractions").collect()).length,
        reviews: (await db.query("reviewItems").collect()).length,
        notices: (await db.query("notifications").collect()).length,
        jobs: (await db.system.query("_scheduled_functions").collect()).length,
      }));
    expect(await counts()).toEqual({ posts: 1, votes: 1, reviews: 1, notices: 1, jobs: 1 });
    const different = await submit("Unrelated content");
    expect(different.feedbackId).not.toBe(first.feedbackId);
    expect(await counts()).toEqual({ posts: 2, votes: 2, reviews: 2, notices: 2, jobs: 2 });
    await Bun.sleep(0);
    await t.finishInProgressScheduledFunctions();
  } finally {
    capture.mockRestore();
  }
});
