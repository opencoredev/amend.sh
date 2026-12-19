import { describe, expect, test } from "bun:test";

import { JSDOM } from "jsdom";
import { createAmendPanel, loadAmendPanelData } from "../packages/sdk/src/embed";

describe("Amend embed", () => {
  test("loads user-specific shipped updates when a user id is provided", async () => {
    const calls: string[] = [];
    const data = await loadAmendPanelData(
      {
        portal: async () => {
          calls.push("portal");
          return { changelog: [], roadmap: [] };
        },
        updatesForUser: async (userId: string) => {
          calls.push(`updates:${userId}`);
          return {
            notifications: [{ body: "Webhook retries shipped.", title: "Requested work shipped" }],
            roadmap: [{ status: "shipped", title: "Webhook retries" }],
            seenUpdateKeys: [],
            user: { externalUserId: userId },
          };
        },
      },
      "user-1",
    );

    expect(calls).toEqual(["updates:user-1"]);
    expect(data.notifications?.[0]?.title).toBe("Requested work shipped");
  });

  test("loads generic portal data when no user id is provided", async () => {
    const calls: string[] = [];
    await loadAmendPanelData({
      portal: async () => {
        calls.push("portal");
        return { changelog: [], roadmap: [] };
      },
      updatesForUser: async (userId: string) => {
        calls.push(`updates:${userId}`);
        return { notifications: [], seenUpdateKeys: [], user: { externalUserId: userId } };
      },
    });

    expect(calls).toEqual(["portal"]);
  });
});

test("the panel keeps the newest successful refresh and edits made during submit", async () => {
  const dom = new JSDOM("", { url: "http://portal.example.test" });
  const globals = ["document", "window", "FormData"] as const;
  const previous = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  try {
    for (const name of globals) {
      Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] });
    }
    const requests: PromiseWithResolvers<Response>[] = [];
    const panel = createAmendPanel({
      project: "acme",
      fetch: () => {
        const request = Promise.withResolvers<Response>();
        requests.push(request);
        return request.promise;
      },
    });
    const root = panel.element.shadowRoot;
    const updates = root?.querySelector("[data-updates]");
    const form = root?.querySelector("form");
    const title = form?.querySelector<HTMLInputElement>("[name=title]");
    if (!updates || !form || !title) throw new Error("Missing panel controls");
    function next() {
      const pending = requests.shift();
      if (!pending) throw new Error("Missing panel request");
      return pending;
    }
    const response = (title: string) => Response.json({ changelog: [{ title }] });
    const initial = next();
    const latest = panel.refresh();
    next().resolve(response("Newer"));
    await latest;
    initial.resolve(response("Older"));
    await Bun.sleep(0);
    expect(updates.textContent).toContain("Newer");

    const retry = panel.refresh();
    const older = next();
    const failed = panel.refresh();
    next().reject(new Error("offline"));
    await expect(failed).rejects.toThrow("offline");
    older.resolve(response("Recovered"));
    await retry;
    expect(updates.textContent).toContain("Recovered");

    title.value = "Submitted";
    form.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    const submit = next();
    title.value = "Draft in progress";
    submit.resolve(Response.json({}, { status: 201 }));
    await Bun.sleep(0);
    next().resolve(response("Refreshed"));
    await Bun.sleep(0);
    expect(title.value).toBe("Draft in progress");
    expect(updates.textContent).toContain("Refreshed");
  } finally {
    dom.window.close();
    globals.forEach((name, i) => {
      const descriptor = previous[i];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
});
