import { HttpNotificationClient } from "./notifications/client.js";
import { buildApp } from "./app.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { PostgresComplaintsRepository } from "./recordings/postgres-complaints-repository.js";
import { HttpBookingClient } from "./bookings/client.js";
import { DailyRecordingProvider, RecordingProvider } from "./recordings/retention-provider.js";
import { S3RecordingProvider, recordingBucketConfigFromEnv } from "./recordings/s3-recording-provider.js";
import { startRetentionSweeper } from "./recordings/retention-sweep.js";
import { HttpAuditLogClient } from "./admin/audit-log-client.js";
import { logger } from "./logger.js";

const port = Number(process.env.PORT ?? 3009);
const retentionMins = Number(process.env.RECORDING_RETENTION_MINS ?? 15);

// fail closed, same philosophy as every other service's INTERNAL_SERVICE_TOKEN check -- an unset
// token would otherwise mean this service silently accepts any internal request
if (!process.env.INTERNAL_SERVICE_TOKEN) {
  logger.fatal("INTERNAL_SERVICE_TOKEN is not set, refusing to start");
  process.exit(1);
}

// "daily" (Daily's cloud recordings) or "bucket": per-person audio files that LiveKit's Egress
// writes to RECORDINGS_BUCKET
const recordingSource = (process.env.RECORDING_SOURCE || "daily").toLowerCase();
if (recordingSource !== "daily" && recordingSource !== "bucket") {
  logger.fatal({ recordingSource }, "RECORDING_SOURCE must be daily or bucket, refusing to start");
  process.exit(1);
}
const recordingProvider: RecordingProvider =
  recordingSource === "bucket" ? new S3RecordingProvider(recordingBucketConfigFromEnv()) : new DailyRecordingProvider();

const dbPool = buildDbPool();
const complaintsRepository = new PostgresComplaintsRepository(dbPool);

runMigrations(dbPool)
  .then(() => {
    const app = buildApp(
      complaintsRepository,
      new HttpBookingClient(),
      process.env.INTERNAL_SERVICE_TOKEN,
      recordingProvider,
      new HttpAuditLogClient(),
      new HttpNotificationClient(),
    );

    // only runs against real Daily.co if a key is configured -- keeps local/test boot working
    // without one, same as meeting-service's DailyVideoProvider only being reached at call time
    if (recordingSource === "bucket" || process.env.DAILY_API_KEY) {
      startRetentionSweeper(recordingProvider, complaintsRepository, retentionMins);
    } else {
      logger.warn("DAILY_API_KEY not set, recording retention sweep disabled");
    }

    return app.listen({ port, host: "0.0.0.0" }).then(() => app.log.info({ port }, "recording-service listening"));
  })
  .catch((err) => {
    logger.error({ err }, "recording-service failed to start");
    process.exit(1);
  });
