import { fetchJsonOrThrow } from "./http";

const post = (action: "subscribe" | "unsubscribe", body: unknown): Promise<{ ok: true }> =>
  fetchJsonOrThrow(`/api/push/${action}`, `${action} notifications`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** The server's push key, or null when it doesn't send notifications. */
export const fetchPushKey = (): Promise<string | null> =>
  fetchJsonOrThrow<{ publicKey: string | null }>("/api/push", "load notification settings").then(
    (r) => r.publicKey,
  );

export const savePushSubscription = (subscription: PushSubscription) =>
  post("subscribe", subscription.toJSON());

export const deletePushSubscription = (endpoint: string) => post("unsubscribe", { endpoint });
