import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { scope } from "../src/data";
import { seedClashProjects } from "./helpers";

describe("project scope isolation & rule 5.3 triggers", () => {
  it("isolates subscribers, installs, campaigns, and outbox between two clashing projects", async () => {
    const f = await seedClashProjects();
    const scopeA = scope(env, f.projectA);
    const scopeB = scope(env, f.projectB);

    // Same email and id exist independently in both projects with different names and channels.
    const subA = await scopeA.subscriberByEmail(f.sharedEmail);
    const subB = await scopeB.subscriberByEmail(f.sharedEmail);
    expect(subA?.name).toBe("Alpha Reader");
    expect(subA?.channel).toBe("stable");
    expect(subB?.name).toBe("Beta Project Reader");
    expect(subB?.channel).toBe("beta");

    // Mutating subscriber in A must not touch B.
    await scopeA.unsubscribeSubscriber(f.sharedSubscriberId, "2026-12-14T00:00:00.000Z");
    expect((await scopeA.subscriberById(f.sharedSubscriberId))?.status).toBe("unsubscribed");
    expect((await scopeB.subscriberById(f.sharedSubscriberId))?.status).toBe("subscribed");

    // Deleting subscriber in A must not delete B's subscriber or install link.
    await scopeA.deleteSubscriber(f.sharedSubscriberId);
    expect(await scopeA.subscriberById(f.sharedSubscriberId)).toBeNull();
    expect(await scopeA.findInstallSubscriber(f.sharedInstallId)).toBeNull();
    expect((await scopeB.subscriberById(f.sharedSubscriberId))?.status).toBe("subscribed");
    expect(await scopeB.findInstallSubscriber(f.sharedInstallId)).toBe(f.sharedSubscriberId);

    // Campaigns with identical ids stay separate.
    expect((await scopeA.getCampaign(f.sharedCampaignId))?.subject).toBe("Alpha Issue 1");
    expect((await scopeB.getCampaign(f.sharedCampaignId))?.subject).toBe("Beta Project Issue 1");
    await scopeA.deleteCampaign(f.sharedCampaignId);
    expect(await scopeA.getCampaign(f.sharedCampaignId)).toBeNull();
    expect((await scopeB.getCampaign(f.sharedCampaignId))?.subject).toBe("Beta Project Issue 1");

    // Outbox is scoped per project.
    await scopeA.insertOutbox([
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        categoryId: "updates",
        to: f.sharedEmail,
        from: "Alpha <news@example.com>",
        subject: "Only in A",
        html: "<p>A</p>",
        text: "A",
        createdAt: "2026-12-14T00:00:00.000Z",
      },
    ]);
    expect(await scopeA.listOutbox()).toHaveLength(1);
    expect(await scopeB.listOutbox()).toHaveLength(0);
    expect(await scopeB.getOutboxItem("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBeNull();
  });

  it("enforces rule 5.3 triggers against cross-project references", async () => {
    const f = await seedClashProjects();
    const scopeA = scope(env, f.projectA);
    const scopeB = scope(env, f.projectB);

    // Create a sender and layout that exist ONLY in project B.
    await scopeB.createSender({
      id: "only-in-b",
      label: "B Only",
      fromName: "B",
      fromAddress: "b@example.com",
    });
    await scopeB.createLayout({
      id: "layout-only-in-b",
      name: "B Layout",
      html: "{{content}}",
      text: "{{content}}",
    });

    // Project A must be rejected when referencing project B's sender or layout.
    await expect(
      scopeA.createCategory({
        id: "bad-sender-cat",
        type: "topic",
        label: "Bad",
        senderId: "only-in-b",
      }),
    ).rejects.toThrow(/sender_id/);

    await expect(
      scopeA.createCategory({
        id: "bad-layout-cat",
        type: "topic",
        label: "Bad",
        layoutId: "layout-only-in-b",
      }),
    ).rejects.toThrow(/layout_id/);

    // Project A campaign referencing a non-existent category in A is rejected.
    await expect(
      scopeA.createCampaign({
        id: "33333333-3333-4333-8333-333333333333",
        categoryId: "no-such-category",
        subject: "Bad",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      }),
    ).rejects.toThrow(/category_id/);

    // Campaign recipient referencing a subscriber only in B is rejected for A's campaign.
    await scopeB.createSubscriber({
      id: "44444444-4444-4444-8444-444444444444",
      email: "only-b@example.com",
      name: "B Only",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: "2026-12-14T00:00:00.000Z",
    });

    await expect(
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
         VALUES (?, ?, ?, 'queued')`,
      )
        .bind(f.projectA, f.sharedCampaignId, "44444444-4444-4444-8444-444444444444")
        .run(),
    ).rejects.toThrow(/subscriber_id/);
  });
});
