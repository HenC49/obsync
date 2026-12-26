import { describe, expect, it } from "vitest";
import { TransferMeter } from "../src/sync/transfer-meter";
import { formatEta, formatSpeed } from "../src/utils/path";

describe("TransferMeter and formatting helpers", () => {
  it("computes sliding-window upload/download speeds and ETA", () => {
    const meter = new TransferMeter({ totalBytes: 10_000, windowMs: 5_000 });
    meter.recordTransfer({
      direction: "upload",
      bytes: 2_000,
      startMs: 1_000,
      endMs: 2_000,
    });
    meter.recordTransfer({
      direction: "download",
      bytes: 3_000,
      startMs: 2_000,
      endMs: 3_000,
    });

    const snap = meter.getSnapshot(3_000);
    expect(snap.transferredBytes).toBe(5_000);
    expect(snap.uploadedBytes).toBe(2_000);
    expect(snap.downloadedBytes).toBe(3_000);
    // upload span: 3000-1000 = 2s -> 1000 B/s
    expect(snap.uploadSpeedBps).toBe(1_000);
    // download span: 3000-2000 = 1s -> 3000 B/s
    expect(snap.downloadSpeedBps).toBe(3_000);
    // overall span: 3000-1000 = 2s -> 2500 B/s, remaining 5000 -> ETA 2s
    expect(snap.overallSpeedBps).toBe(2_500);
    expect(snap.etaSeconds).toBe(2);
  });

  it("excludes rapid uploads from speed calculation and expires stale samples", () => {
    const meter = new TransferMeter({ totalBytes: 8_000, windowMs: 4_000 });
    meter.recordTransfer({
      direction: "upload",
      bytes: 4_000,
      startMs: 1_000,
      endMs: 1_010,
      rapid: true,
    });

    const afterRapid = meter.getSnapshot(1_010);
    expect(afterRapid.transferredBytes).toBe(4_000);
    expect(afterRapid.uploadSpeedBps).toBe(0);
    expect(afterRapid.etaSeconds).toBeNull();

    meter.recordTransfer({
      direction: "download",
      bytes: 2_000,
      startMs: 1_000,
      endMs: 2_000,
    });
    expect(meter.getSnapshot(2_000).downloadSpeedBps).toBe(2_000);
    // After windowMs elapses past endMs, speed returns to 0
    expect(meter.getSnapshot(6_500).downloadSpeedBps).toBe(0);
  });

  it("formats speed and ETA cleanly", () => {
    expect(formatSpeed(0)).toBe("");
    expect(formatSpeed(1024)).toBe("1.00 KB/s");
    expect(formatSpeed(2 * 1024 * 1024)).toBe("2.00 MB/s");

    expect(formatEta(null)).toBe("");
    expect(formatEta(0)).toBe("");
    expect(formatEta(12)).toBe("12秒");
    expect(formatEta(75)).toBe("1分15秒");
    expect(formatEta(3660)).toBe("1小时1分");
  });
});
