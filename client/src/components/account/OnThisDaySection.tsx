import { useEffect, useState, useSyncExternalStore } from "react";
import { fetchPushKey } from "../../api/push";
import { getInstallState, subscribeInstallState } from "../../install";
import { logFailure } from "../../logFailure";
import { disablePush, enablePush, getPushSubscription, isPushSupported } from "../../push";

type Props = {
  isOpen: boolean;
  sectionClassName?: string;
  titleClassName?: string;
  hintClassName?: string;
};

/**
 * Turns the daily "on this day" notification on or off for this device.
 * Only in the installed app, and only when the server can send notifications.
 */
export const OnThisDaySection = ({
  isOpen,
  sectionClassName,
  titleClassName,
  hintClassName,
}: Props) => {
  const installState = useSyncExternalStore(subscribeInstallState, getInstallState, getInstallState);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [isOn, setIsOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const available = installState === "installed" && isPushSupported();

  useEffect(() => {
    if (!isOpen || !available) return;
    setProblem(null);
    Promise.all([fetchPushKey(), getPushSubscription()])
      .then(([key, subscription]) => {
        setPublicKey(key);
        setIsOn(subscription !== null);
      })
      .catch(logFailure("push.load.failed", "Could not load the notification setting"));
  }, [isOpen, available]);

  if (!available || !publicKey) return null;

  const handleToggle = async () => {
    setBusy(true);
    setProblem(null);
    try {
      if (isOn) {
        await disablePush();
        setIsOn(false);
      } else if (await enablePush(publicKey)) {
        setIsOn(true);
      } else {
        setProblem("Notifications are blocked. Allow them for Photrix in your device's settings.");
      }
    } catch (error) {
      logFailure("push.toggle.failed", "Could not change the notification setting")(error);
      setProblem("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={sectionClassName} aria-labelledby="on-this-day-title">
      <h3 id="on-this-day-title" className={titleClassName}>
        On this day
      </h3>
      <p className={hintClassName}>
        {isOn
          ? "This device gets a photo from this day in a past year, every morning."
          : "Get one notification each morning with a photo from this day in a past year."}
      </p>
      <div>
        <button
          className={isOn ? "btn btn-subtle" : "btn btn-primary"}
          onClick={() => void handleToggle()}
          disabled={busy}
        >
          {isOn ? "Turn off" : "Turn on"}
        </button>
      </div>
      {problem && (
        <p className={hintClassName} role="alert">
          {problem}
        </p>
      )}
    </section>
  );
};
