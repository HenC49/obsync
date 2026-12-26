export interface TransferSample {
  startMs: number;
  endMs: number;
  bytes: number;
}

export interface TransferSnapshot {
  transferredBytes: number;
  totalBytes: number;
  uploadedBytes: number;
  downloadedBytes: number;
  uploadSpeedBps: number;
  downloadSpeedBps: number;
  overallSpeedBps: number;
  etaSeconds: number | null;
}

export interface TransferMeterOptions {
  totalBytes?: number;
  windowMs?: number;
  now?: () => number;
}

/**
 * Pure TypeScript sliding-window throughput meter for upload/download speeds and ETA.
 */
export class TransferMeter {
  private totalBytes: number;
  private transferredBytes = 0;
  private uploadedBytes = 0;
  private downloadedBytes = 0;
  private readonly windowMs: number;
  private readonly now: () => number;
  private uploadSamples: TransferSample[] = [];
  private downloadSamples: TransferSample[] = [];

  constructor(options: TransferMeterOptions = {}) {
    this.totalBytes = Math.max(0, options.totalBytes ?? 0);
    this.windowMs = Math.max(500, options.windowMs ?? 5000);
    this.now = options.now ?? Date.now;
  }

  setTotalBytes(total: number): void {
    this.totalBytes = Math.max(0, total);
  }

  addTotalBytes(delta: number): void {
    if (delta > 0) {
      this.totalBytes += delta;
    }
  }

  recordTransfer(params: {
    direction: "upload" | "download";
    bytes: number;
    startMs: number;
    endMs?: number;
    rapid?: boolean;
  }): void {
    const bytes = Math.max(0, params.bytes);
    if (bytes === 0) return;

    this.transferredBytes += bytes;
    if (params.direction === "upload") {
      this.uploadedBytes += bytes;
    } else {
      this.downloadedBytes += bytes;
    }

    // Rapid uploads (秒传) advance transferredBytes without skewing network speed
    if (params.rapid) return;

    const endMs = params.endMs ?? this.now();
    const startMs = Math.min(params.startMs, endMs);
    const sample: TransferSample = { startMs, endMs, bytes };

    if (params.direction === "upload") {
      this.uploadSamples.push(sample);
    } else {
      this.downloadSamples.push(sample);
    }
    this.prune(endMs);
  }

  getSnapshot(nowMs?: number): TransferSnapshot {
    const now = nowMs ?? this.now();
    this.prune(now);

    const uploadSpeedBps = this.computeSpeed(this.uploadSamples, now);
    const downloadSpeedBps = this.computeSpeed(this.downloadSamples, now);
    const allSamples = [...this.uploadSamples, ...this.downloadSamples];
    const overallSpeedBps = this.computeSpeed(allSamples, now);

    const remainingBytes = this.totalBytes - this.transferredBytes;
    const etaSeconds =
      overallSpeedBps > 0 && remainingBytes > 0
        ? Math.ceil(remainingBytes / overallSpeedBps)
        : null;

    return {
      transferredBytes: this.transferredBytes,
      totalBytes: Math.max(this.totalBytes, this.transferredBytes),
      uploadedBytes: this.uploadedBytes,
      downloadedBytes: this.downloadedBytes,
      uploadSpeedBps,
      downloadSpeedBps,
      overallSpeedBps,
      etaSeconds,
    };
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    this.uploadSamples = this.uploadSamples.filter((s) => s.endMs >= cutoff);
    this.downloadSamples = this.downloadSamples.filter((s) => s.endMs >= cutoff);
  }

  private computeSpeed(samples: TransferSample[], now: number): number {
    if (samples.length === 0) return 0;
    const cutoff = now - this.windowMs;
    let sumBytes = 0;
    let earliestStart = now;

    for (const s of samples) {
      sumBytes += s.bytes;
      const effectiveStart = Math.max(cutoff, s.startMs);
      if (effectiveStart < earliestStart) {
        earliestStart = effectiveStart;
      }
    }

    const spanSec = Math.max(0.1, (now - earliestStart) / 1000);
    return Math.round(sumBytes / spanSec);
  }
}
