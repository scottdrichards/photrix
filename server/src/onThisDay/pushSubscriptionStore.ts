import type { AsyncSqlite } from "../common/asyncSqlite.ts";

export type PushSubscriptionRow = {
  endpoint: string;
  p256dh: string;
  auth: string;
  sessionToken: string;
};

/** Devices that asked for the daily photo: the only code that touches `push_subscriptions`. */
export class PushSubscriptionStore {
  constructor(private readonly db: AsyncSqlite) {}

  /** `lastSentOn` only applies to a new device; one already here keeps its own. */
  async save(row: PushSubscriptionRow, lastSentOn: string | null): Promise<void> {
    await this.db.run(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, sessionToken, lastSentOn)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = excluded.p256dh, auth = excluded.auth, sessionToken = excluded.sessionToken`,
      [row.endpoint, row.p256dh, row.auth, row.sessionToken, lastSentOn],
    );
  }

  async remove(endpoint: string): Promise<void> {
    await this.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint]);
  }

  /** Devices not yet sent anything on `date`. */
  due(date: string): Promise<PushSubscriptionRow[]> {
    return this.db.all<PushSubscriptionRow>(
      "SELECT endpoint, p256dh, auth, sessionToken FROM push_subscriptions WHERE lastSentOn IS NOT ?",
      [date],
    );
  }

  /** Marks `date` as sent. False when it already was, or the device is gone. */
  async claim(endpoint: string, date: string): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE push_subscriptions SET lastSentOn = ? WHERE endpoint = ? AND lastSentOn IS NOT ?",
      [date, endpoint, date],
    );
    return changes !== 0;
  }

  async unclaim(endpoint: string): Promise<void> {
    await this.db.run("UPDATE push_subscriptions SET lastSentOn = NULL WHERE endpoint = ?", [
      endpoint,
    ]);
  }
}
