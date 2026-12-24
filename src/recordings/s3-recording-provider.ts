import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { RecordingInfo, RecordingProvider, RecordingTrack } from "./retention-provider.js";

// Recordings that LiveKit's Egress service writes to a bucket, one audio file per person:
//   recordings/<room>/<start ms>-<user id>-<track sid>.ogg   (see meeting-service's recordingPath)
// Each file is one "recording" here. Its age counts from when Egress finished uploading it, the
// end of that person's time in the call, so a long session is never swept while it is running.

const FILE_NAME = /^recordings\/([^/]+)\/(\d+)-(.+)-(TR_[A-Za-z0-9]+)\.ogg$/;
// long enough to open the file from the admin dashboard, short enough that a copied link dies soon
const PLAYBACK_URL_EXPIRY_SECONDS = 10 * 60;

export interface RecordingBucketConfig {
  bucket: string;
  // a custom S3-compatible endpoint (the local stack's SeaweedFS); omit for AWS S3
  endpoint?: string;
  // only with an endpoint: the origin browsers use in front of the bucket path ("" = same origin)
  publicBaseUrl?: string;
}

export function recordingBucketConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RecordingBucketConfig {
  if (!env.RECORDINGS_BUCKET) throw new Error("RECORDINGS_BUCKET is not set");
  return {
    bucket: env.RECORDINGS_BUCKET,
    endpoint: env.RECORDINGS_S3_ENDPOINT || undefined,
    publicBaseUrl: (env.RECORDINGS_PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
  };
}

export class S3RecordingProvider implements RecordingProvider {
  private readonly client: S3Client;

  constructor(private readonly config: RecordingBucketConfig) {
    this.client = new S3Client({
      region: process.env.AWS_REGION ?? "us-east-1",
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    });
  }

  private async listUnder(prefix: string): Promise<{ key: string; lastModified: Date }[]> {
    const found: { key: string; lastModified: Date }[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of page.Contents ?? []) {
        if (item.Key) found.push({ key: item.Key, lastModified: item.LastModified ?? new Date(0) });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return found;
  }

  async listRecordings(): Promise<RecordingInfo[]> {
    const recordings: RecordingInfo[] = [];
    for (const { key, lastModified } of await this.listUnder("recordings/")) {
      const match = FILE_NAME.exec(key);
      if (!match) continue;
      recordings.push({ id: key, roomName: match[1], startTs: Math.floor(lastModified.getTime() / 1000) });
    }
    return recordings;
  }

  async deleteRecording(id: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: id }));
  }

  async getTracksForRoom(roomName: string): Promise<RecordingTrack[]> {
    const tracks: RecordingTrack[] = [];
    for (const { key } of await this.listUnder(`recordings/${roomName}/`)) {
      const match = FILE_NAME.exec(key);
      if (!match) continue;
      tracks.push({
        userId: match[3],
        startedAt: new Date(Number(match[2])).toISOString(),
        url: await this.playbackUrl(key),
      });
    }
    return tracks.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  }

  async getAccessLinkForRoom(roomName: string): Promise<string | null> {
    return (await this.getTracksForRoom(roomName))[0]?.url ?? null;
  }

  private async playbackUrl(key: string): Promise<string> {
    const command = new GetObjectCommand({ Bucket: this.config.bucket, Key: key });
    const signedUrl = await getSignedUrl(this.client, command, { expiresIn: PLAYBACK_URL_EXPIRY_SECONDS });
    if (!this.config.endpoint) return signedUrl;
    // the URL is signed for the internal endpoint; browsers reach the same path through the proxy
    const signed = new URL(signedUrl);
    return `${this.config.publicBaseUrl ?? ""}${signed.pathname}${signed.search}`;
  }
}
