import { describe, expect, it } from "vitest";
import { recordingBucketConfigFromEnv } from "./s3-recording-provider.js";
import { parseBookingIdFromRoomName } from "./retention-sweep.js";

describe("recordingBucketConfigFromEnv", () => {
  it("needs a bucket", () => {
    expect(() => recordingBucketConfigFromEnv({})).toThrow("RECORDINGS_BUCKET");
  });

  it("reads the endpoint and trims the public base URL", () => {
    expect(
      recordingBucketConfigFromEnv({
        RECORDINGS_BUCKET: "unblur-recordings",
        RECORDINGS_S3_ENDPOINT: "http://objectstore:8333",
        RECORDINGS_PUBLIC_BASE_URL: "https://app.example/",
      }),
    ).toEqual({ bucket: "unblur-recordings", endpoint: "http://objectstore:8333", publicBaseUrl: "https://app.example" });
  });
});

describe("Egress room names", () => {
  it("still map back to their booking, so the sweep keeps recordings with an open complaint", () => {
    const bookingId = "7d66cf34-1111-4222-8333-944455556666";
    expect(parseBookingIdFromRoomName(`resolution-${bookingId}-0123456789abcdef`)).toBe(bookingId);
  });
});
