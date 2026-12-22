import { useEffect, useState } from "react";
import { type FeedbackItem, fetchFeedbackItems } from "../../api";
import css from "./StatusModal.module.css";

const STATUS_COLORS: Record<string, string> = {
  open: "#6b7280",
  active: "#f97316",
  completed: "#22c55e",
};

export const DevTracker = () => {
  const [items, setItems] = useState<FeedbackItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(null);
    fetchFeedbackItems()
      .then((data) => {
        if (!cancelled) setItems(data);
      })
      .catch((err) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : "Failed to load feedback items");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <span className={css.errorText}>{error}</span>;
  if (!items) return <progress />;
  if (items.length === 0)
    return <span className={css.emptyText}>No feedback items yet.</span>;

  const groups: { label: string; status: string; items: FeedbackItem[] }[] = [
    {
      label: "Active",
      status: "active",
      items: items.filter((i) => i.status === "active"),
    },
    { label: "Open", status: "open", items: items.filter((i) => i.status === "open") },
    {
      label: "Completed",
      status: "completed",
      items: items.filter((i) => i.status === "completed"),
    },
  ];

  return (
    <div className={css.devTracker}>
      {groups.map((group) => {
        if (group.items.length === 0) return null;
        return (
          <div key={group.status} className={css.devTrackerGroup}>
            <span className={css.label}>
              <span
                className={css.statusDot}
                style={{ backgroundColor: STATUS_COLORS[group.status] ?? "#6b7280" }}
              />
              {group.label}
            </span>
            {group.items.map((item) => (
              <div key={item.id} className={css.feedbackRow}>
                <span className={css.feedbackId}>#{item.id}</span>
                <span className={css.feedbackText}>{item.text}</span>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
};
