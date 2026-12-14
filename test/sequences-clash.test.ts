import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { sequenceScope } from "../src/data";
import { onSubscriberConfirmed, onSubscriberUnsubscribed, runSequencesCron } from "../src/sequences";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";

/**
 * Isolation & clash suite for every sequence endpoint and engine path (design 19.5, rule 5.2).
 * Two projects ('alpha' and 'beta-proj') share the exact same email, subscriber id, category id,
 * sender id, and sequence id ('clash-seq').
 */
describe("Sequences clash suite: two projects, same email, same ids", () => {
  it("isolates sequence CRUD, lifecycle, enrollments, triggers, exits, pacing, and test-run between projects", async () => {
    const { fixture, scopeA, scopeB, adminFetch } = await createClashContext({ withAdmin: true });
      // Mark senders as checked so delivery pipeline can send
      await scopeA.recordSenderCheck(fixture.sharedSenderId, "ok", "test", "2026-12-10T10:00:00.000Z");
      await scopeB.recordSenderCheck(fixture.sharedSenderId, "ok", "test", "2026-12-10T10:00:00.000Z");

      // Create a category that exists ONLY in project B
      await scopeB.createCategory({
        id: "only-in-b",
        type: "topic",
        label: "Only B",
        senderId: fixture.sharedSenderId,
        layoutId: "default",
      });

      // 1. Project A cannot reference Project B's category
      const badCat = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences`,
        jsonPost({
          id: "cross-cat",
          name: "Cross Cat",
          trigger: "confirmed",
          steps: [
            {
              delay_minutes: 0,
              category_id: "only-in-b",
              subject: "Should fail",
              body_md: "Cross-project category.",
            },
          ],
        }),
      );
      expect(badCat.status).toBe(400);

      // 2. Create sequences with the EXACT SAME id ('clash-seq') in both projects
      const stepA = {
        delay_minutes: 0,
        category_id: fixture.sharedCategoryId,
        subject: "Alpha Welcome",
        body_md: "From Alpha.",
      };
      const stepB = {
        delay_minutes: 0,
        category_id: fixture.sharedCategoryId,
        subject: "Beta Welcome",
        body_md: "From Beta.",
      };

      const createA = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences`,
        jsonPost({ id: "clash-seq", name: "Alpha Seq", trigger: "confirmed", status: "active", steps: [stepA] }),
      );
      expect(createA.status).toBe(201);

      const createB = await adminFetch(
        `/api/admin/projects/${fixture.projectB}/sequences`,
        jsonPost({ id: "clash-seq", name: "Beta Seq", trigger: "confirmed", status: "active", steps: [stepB] }),
      );
      expect(createB.status).toBe(201);

      // 3. GET /sequences and GET /sequences/:id return only their own project's data
      const getA = (await (
        await adminFetch(`/api/admin/projects/${fixture.projectA}/sequences/clash-seq`)
      ).json()) as { sequence: { name: string }; steps: { subject: string }[] };
      const getB = (await (
        await adminFetch(`/api/admin/projects/${fixture.projectB}/sequences/clash-seq`)
      ).json()) as { sequence: { name: string }; steps: { subject: string }[] };
      expect(getA.sequence.name).toBe("Alpha Seq");
      expect(getA.steps[0]?.subject).toBe("Alpha Welcome");
      expect(getB.sequence.name).toBe("Beta Seq");
      expect(getB.steps[0]?.subject).toBe("Beta Welcome");

      // 4. PATCH in A does not mutate B
      const patchA = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/clash-seq`,
        jsonPatch({ name: "Alpha Renamed" }),
      );
      expect(patchA.status).toBe(200);
      expect((await sequenceScope(env, fixture.projectB).getSequence("clash-seq"))?.name).toBe("Beta Seq");

      // 5. Trigger confirmed in A enrolls ONLY A, not B (same subscriber id & email)
      const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
      const t0Iso = new Date(t0).toISOString();
      expect(await onSubscriberConfirmed(env, fixture.projectA, fixture.sharedSubscriberId, t0Iso)).toBe(1);
      expect(await sequenceScope(env, fixture.projectA).getEnrollment("clash-seq", fixture.sharedSubscriberId)).not.toBeNull();
      expect(await sequenceScope(env, fixture.projectB).getEnrollment("clash-seq", fixture.sharedSubscriberId)).toBeNull();

      // 6. Enroll same subscriber id in B too; per-person daily pacing is PER PROJECT so BOTH send on the same day!
      expect(await onSubscriberConfirmed(env, fixture.projectB, fixture.sharedSubscriberId, t0Iso)).toBe(1);

      const cronRes = await runSequencesCron(env, { nowMs: t0 });
      expect(cronRes.sent).toBe(2);
      expect(cronRes.deferredByPacing).toBe(0);

      const outboxA = await scopeA.listOutbox(10);
      const outboxB = await scopeB.listOutbox(10);
      expect(outboxA.some((m) => m.subject === "Alpha Welcome")).toBe(true);
      expect(outboxA.some((m) => m.subject === "Beta Welcome")).toBe(false);
      expect(outboxB.some((m) => m.subject === "Beta Welcome")).toBe(true);
      expect(outboxB.some((m) => m.subject === "Alpha Welcome")).toBe(false);

      // 7. Pause / resume / delete in A does NOT affect B
      const createA2 = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences`,
        jsonPost({ id: "iso-2", name: "Iso A", trigger: "manual", status: "active", steps: [stepA] }),
      );
      expect(createA2.status).toBe(201);
      const createB2 = await adminFetch(
        `/api/admin/projects/${fixture.projectB}/sequences`,
        jsonPost({ id: "iso-2", name: "Iso B", trigger: "manual", status: "active", steps: [stepB] }),
      );
      expect(createB2.status).toBe(201);

      // Enroll same subscriber id in both iso-2 sequences
      expect(
        (
          await adminFetch(
            `/api/admin/projects/${fixture.projectA}/sequences/iso-2/enrollments`,
            jsonPost({ subscriber_id: fixture.sharedSubscriberId }),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await adminFetch(
            `/api/admin/projects/${fixture.projectB}/sequences/iso-2/enrollments`,
            jsonPost({ subscriber_id: fixture.sharedSubscriberId }),
          )
        ).status,
      ).toBe(200);

      // Unsubscribing in A exits ONLY A's enrollment; B remains active
      await onSubscriberUnsubscribed(env, fixture.projectA, fixture.sharedSubscriberId, t0Iso);
      expect((await sequenceScope(env, fixture.projectA).getEnrollment("iso-2", fixture.sharedSubscriberId))?.status).toBe("exited");
      expect((await sequenceScope(env, fixture.projectB).getEnrollment("iso-2", fixture.sharedSubscriberId))?.status).toBe("active");

      // Pause & delete iso-2 in A does not pause or archive iso-2 in B
      expect((await adminFetch(`/api/admin/projects/${fixture.projectA}/sequences/iso-2/pause`, { method: "POST" })).status).toBe(200);
      expect((await sequenceScope(env, fixture.projectB).getSequence("iso-2"))?.status).toBe("active");

      expect((await adminFetch(`/api/admin/projects/${fixture.projectA}/sequences/iso-2?mode=stop`, { method: "DELETE" })).status).toBe(200);
      expect((await sequenceScope(env, fixture.projectB).getSequence("iso-2"))?.status).toBe("active");

      // Removing enrollment in B via DELETE endpoint works and returns 404 on A
      const delEnrB = await adminFetch(
        `/api/admin/projects/${fixture.projectB}/sequences/iso-2/enrollments/${fixture.sharedSubscriberId}`,
        { method: "DELETE" },
      );
      expect(delEnrB.status).toBe(200);
      const delEnrA = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/iso-2/enrollments/${fixture.sharedSubscriberId}`,
        { method: "DELETE" },
      );
      expect(delEnrA.status).toBe(404);

      // Test-run in A writes only to A's outbox, and /outbox/:id isolates seq-test-* items
      await scopeA.clearOutbox();
      await scopeB.clearOutbox();
      const trA = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/clash-seq/test-run`,
        jsonPost({ to: fixture.sharedEmail }),
      );
      expect(trA.status).toBe(200);
      const trAJson = (await trA.json()) as { outbox_ids: string[] };
      expect((await scopeA.listOutbox(10)).length).toBe(1);
      expect((await scopeB.listOutbox(10)).length).toBe(0);
      expect((await adminFetch(`/api/admin/projects/${fixture.projectA}/outbox/${trAJson.outbox_ids[0]}`)).status).toBe(200);
      expect((await adminFetch(`/api/admin/projects/${fixture.projectB}/outbox/${trAJson.outbox_ids[0]}`)).status).toBe(404);

      // Step preview isolates categories per project (cannot preview Project B's category from Project A)
      const prevBad = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/preview`,
        jsonPost({ category_id: "only-in-b", subject: "Nope", body_md: "Nope" }),
      );
      expect(prevBad.status).toBe(404);
      const prevGood = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/preview`,
        jsonPost({ category_id: fixture.sharedCategoryId, subject: "Alpha Preview", body_md: "Body" }),
      );
      expect(prevGood.status).toBe(200);

      // Enrollment query filter isolates same email between projects
      const enrQueryA = await adminFetch(
        `/api/admin/projects/${fixture.projectA}/sequences/clash-seq/enrollments?query=${encodeURIComponent(fixture.sharedEmail)}`,
      );
      expect(((await enrQueryA.json()) as { total: number }).total).toBe(1);
  });
});
