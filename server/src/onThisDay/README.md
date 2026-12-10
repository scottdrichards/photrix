# onThisDay

One Web Push notification a day, per subscribed device, about a photo taken on
this day in an earlier year. Off until `PHOTRIX_VAPID_PRIVATE_KEY` is set.

| File | What it owns |
| --- | --- |
| `startOnThisDay.ts` | the daily sender: 9:00 in `PHOTRIX_TIME_ZONE`, catching up until noon after downtime |
| `pickOnThisDayPhoto.ts` | which photo: best-rated stills, then best faces, with some luck; hidden-by-default photos never qualify |
| `pushSubscriptionStore.ts` | the `push_subscriptions` table |
| `isPushServiceEndpoint.ts` | the browser push services the server will POST to |
| `pushImageUrl.ts` | signed, day-long links to small copies of the photo, for the notification's picture |
| `localClock.ts`, `vapidKeys.ts` | today and the hour in a time zone; the public key derived from the private one |

- **At most one a day.** A device's day is claimed in the database before the
  send, so a restart can't repeat it. The claim is given back only when the
  message certainly wasn't accepted. A device that subscribes after 9:00 starts
  the next day, so switching it off and on doesn't repeat it either.
- **A subscription belongs to a sign-in session.** When that session is revoked
  or expires, the subscription is deleted. The client registers again on its
  next signed-in start (`client/src/push.ts`), which also covers a new key.
- The payload is encrypted to the device and holds the link that opens the
  photo, plus two links to small JPEG copies of it: `image` (640 px tall, the
  large picture) and `icon` (160 px). The notification text is fixed in
  `client/public/sw.js`.
- **The picture links are signed, not signed in.** The browser fetches a
  notification's picture itself, without the token the app sends, so
  `/api/push/image` runs before the auth gate and checks an HMAC (keyed off the
  VAPID private key) over the path and an expiry a day out. A link opens that
  one photo at those two sizes and nothing else. Safari on iOS ignores `image`
  and `icon` and shows the app icon; the tap still opens the photo.
- **The pick honours the owner's "hide by default" filter**, the same one
  `/api/files` applies. A person hidden from the People page is hidden by face
  cluster only: a photo that names them in a keyword tag but whose face isn't
  in that cluster still qualifies, in the library too, unless the filter also
  names the tag.
