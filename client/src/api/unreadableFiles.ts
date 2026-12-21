import type {
  UnreadableFile,
  UnreadableFilesResponse,
  UnreadableRetryResponse,
} from "@photrix/api-contract";
import { fetchJsonOrThrow } from "./http";

export const fetchUnreadableFiles = async (): Promise<UnreadableFile[]> =>
  (
    await fetchJsonOrThrow<UnreadableFilesResponse>(
      "/api/status/unreadable-files",
      "get unreadable files",
    )
  ).files;

/** Queues another attempt at one listed file, or at all of them without a path. */
export const retryUnreadableFiles = async (path?: string): Promise<UnreadableRetryResponse> =>
  await fetchJsonOrThrow<UnreadableRetryResponse>(
    "/api/status/unreadable-files/retry",
    "retry unreadable files",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    },
  );
