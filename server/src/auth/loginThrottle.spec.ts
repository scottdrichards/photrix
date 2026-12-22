import { beforeEach, describe, expect, it } from "@jest/globals";
import { LoginThrottledError, resetLoginThrottle, throttleLogin } from "./loginThrottle.ts";
import { createDeferred } from "../common/createDeferred.fixture.ts";

describe("throttleLogin", () => {
  beforeEach(() => resetLoginThrottle());

  it("passes a successful check through", async () => {
    await expect(throttleLogin("1.2.3.4", "admin", () => Promise.resolve("tok"))).resolves.toBe("tok");
  });

  it("runs at most two checks at once and queues the rest", async () => {
    const checks = Array.from({ length: 4 }, () => createDeferred<string | null>());
    let started = 0;
    const logins = checks.map((check) =>
      throttleLogin("1.2.3.4", "admin", () => {
        started++;
        return check.promise;
      }),
    );
    await new Promise((r) => setImmediate(r));
    expect(started).toBe(2);

    checks[0].resolve("a");
    await logins[0];
    await new Promise((r) => setImmediate(r));
    expect(started).toBe(3);

    for (const check of checks) check.resolve("ok");
    await Promise.all(logins);
    expect(started).toBe(4);
  });

  it("refuses a login once the queue is full", async () => {
    const check = createDeferred<string | null>();
    const logins = Array.from({ length: 18 }, () =>
      throttleLogin(null, "admin", () => check.promise),
    );
    // 2 running + 16 queued; the 19th has nowhere to wait.
    await expect(throttleLogin(null, "admin", () => check.promise)).rejects.toBeInstanceOf(
      LoginThrottledError,
    );
    check.resolve("ok");
    await Promise.all(logins);
  });

  it("locks out a client after 20 failures, and only that client", async () => {
    // Spread over usernames so the per-account budget isn't what trips.
    for (let i = 0; i < 20; i++) {
      await expect(
        throttleLogin("6.6.6.6", `user${i}`, () => Promise.resolve(null)),
      ).resolves.toBeNull();
    }
    await expect(throttleLogin("6.6.6.6", "admin", () => Promise.resolve("tok"))).rejects.toMatchObject({
      retryAfterSeconds: expect.any(Number),
    });
    await expect(throttleLogin("7.7.7.7", "admin", () => Promise.resolve("tok"))).resolves.toBe("tok");
  });

  it("frees the slot when a check throws", async () => {
    for (let i = 0; i < 3; i++) {
      await expect(
        throttleLogin("1.2.3.4", "admin", () => Promise.reject(new Error("boom"))),
      ).rejects.toThrow("boom");
    }
    await expect(throttleLogin("1.2.3.4", "admin", () => Promise.resolve("tok"))).resolves.toBe("tok");
  });

  it("locks out a username after 10 failures from any mix of addresses, and only that username", async () => {
    for (let i = 0; i < 10; i++) {
      await expect(
        throttleLogin(`198.51.100.${i}`, "admin", () => Promise.resolve(null)),
      ).resolves.toBeNull();
    }
    await expect(
      throttleLogin("198.51.100.99", "Admin", () => Promise.resolve("tok")),
    ).rejects.toMatchObject({ retryAfterSeconds: expect.any(Number) });
    await expect(throttleLogin("198.51.100.99", "alice", () => Promise.resolve("tok"))).resolves.toBe(
      "tok",
    );
  });

  it("gives unknown usernames a budget too, so the limit doesn't reveal which exist", async () => {
    for (let i = 0; i < 10; i++) {
      await throttleLogin(`198.51.100.${i}`, "nobody", () => Promise.resolve(null));
    }
    await expect(
      throttleLogin("198.51.100.99", "nobody", () => Promise.resolve(null)),
    ).rejects.toBeInstanceOf(LoginThrottledError);
  });

  it("doesn't count a successful login against the username", async () => {
    for (let i = 0; i < 20; i++) {
      await throttleLogin(`198.51.100.${i}`, "admin", () => Promise.resolve("tok"));
    }
    await expect(throttleLogin("198.51.100.99", "admin", () => Promise.resolve("tok"))).resolves.toBe(
      "tok",
    );
  });
});
