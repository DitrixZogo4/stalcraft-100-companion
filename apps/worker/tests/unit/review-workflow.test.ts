import type { DbClient } from "@stalcraft/db/client";
import { describe, expect, it } from "vitest";
import {
  rejectReviewItem,
  resolveReviewItem,
  ReviewWorkflowError,
} from "../../src/review-workflow.ts";

const REVIEW_ITEM_ID = "01890000-0000-7000-8000-000000000601";
const fakeClient = { db: {}, pool: {} } as unknown as DbClient;

describe("review workflow input validation", () => {
  it("rejects malformed review item ids before touching the database", async () => {
    await expect(
      resolveReviewItem(fakeClient, { reviewItemId: "bad", resolutionNote: "ok" }),
    ).rejects.toMatchObject({
      name: "ReviewWorkflowError",
      code: "invalid_review_item_id",
    });
    await expect(
      rejectReviewItem(fakeClient, { reviewItemId: "bad", resolutionNote: "ok" }),
    ).rejects.toBeInstanceOf(ReviewWorkflowError);
  });

  it("requires a non-empty resolution note for resolved and rejected decisions", async () => {
    for (const note of ["", "   "]) {
      await expect(
        resolveReviewItem(fakeClient, { reviewItemId: REVIEW_ITEM_ID, resolutionNote: note }),
      ).rejects.toMatchObject({ code: "resolution_note_required" });
      await expect(
        rejectReviewItem(fakeClient, { reviewItemId: REVIEW_ITEM_ID, resolutionNote: note }),
      ).rejects.toMatchObject({ code: "resolution_note_required" });
    }
  });

  it("rejects a malformed resolution revision id before touching the database", async () => {
    await expect(
      resolveReviewItem(fakeClient, {
        reviewItemId: REVIEW_ITEM_ID,
        resolutionNote: "confirmed",
        resolutionRevision: { type: "quest", id: "bad" },
      }),
    ).rejects.toMatchObject({ code: "invalid_resolution_revision" });
  });
});
