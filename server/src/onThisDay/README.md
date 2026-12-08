# onThisDay

One Web Push notification a day, per subscribed device, about a photo taken on
this day in an earlier year. Off until `PHOTRIX_VAPID_PRIVATE_KEY` is set.

| File | What it owns |
| --- | --- |
| `startOnThisDay.ts` | the daily sender: 9:00 in `PHOTRIX_TIME_ZONE`, catching up until noon after downtime |
| `pickOnThisDayPhoto.ts` | which photo: best-rated stills, then best faces, with some luck; hidden-by-default photos never qualify |
| `pushSubscriptionStore.ts` | the `push_subscriptions` table |
| `isPushServiceEndpoint.ts` | the browser push services the server will POST to |
| `localClock.ts`, `vapidKeys.ts` | today and the hour in a time zone; the public key derived from the private one |

- **At most one a day.** A device's day is claimed in the database before the
  send, so a restart can't repeat it. The claim is given back only when the
  message certainly wasn't accepted. A device that subscribes after 9:00 starts
  the next day, so switching it off and on doesn't repeat it either.
- **A subscription belongs to a sign-in session.** When that session is revoked
  or expires, the subscription is deleted. The client registers again on its
  next signed-in start (`client/src/push.ts`), which also covers a new key.
- The payload is encrypted to the device and holds only a link to the photo.
  The notification text is fixed in `client/public/sw.js`.
