/** Date-axis helpers for the date histogram: labels and evenly spaced ticks. */

export const formatDate = (value: number) =>
  new Date(value).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

export type Grouping = "day" | "month" | "year";

export const formatTick = (value: number, grouping: Grouping) => {
  const date = new Date(value);
  if (grouping === "year") {
    return date.toLocaleDateString(undefined, { year: "numeric" });
  }
  if (grouping === "month") {
    return date.toLocaleDateString(undefined, { month: "short", year: "numeric" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const diffMonths = (start: number, end: number) => {
  const a = new Date(start);
  const b = new Date(end);
  return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
};

export const buildTicks = (
  domain: { min: number; max: number; span: number } | null,
  grouping: Grouping,
  width: number,
  padding: { left: number; right: number },
) => {
  if (!domain) return [] as number[];
  const inner = Math.max(1, width - padding.left - padding.right);
  const maxTicks = Math.max(2, Math.floor(inner / 90));
  if (maxTicks <= 0) return [];

  if (grouping === "year") {
    const years = Math.max(
      1,
      new Date(domain.max).getFullYear() - new Date(domain.min).getFullYear(),
    );
    const stepChoices = [1, 2, 5, 10, 20, 50];
    const stepYears = stepChoices.find((step) => years / step <= maxTicks) ?? 100;
    const first = new Date(domain.min);
    first.setMonth(0, 1);
    first.setHours(0, 0, 0, 0);
    const ticks: number[] = [];
    const current = new Date(first.getTime());
    while (current.getTime() <= domain.max) {
      ticks.push(current.getTime());
      current.setFullYear(current.getFullYear() + stepYears, 0, 1);
    }
    return ticks;
  }

  if (grouping === "month") {
    const months = Math.max(1, diffMonths(domain.min, domain.max));
    const stepChoices = [1, 2, 3, 6, 12];
    const stepMonths = stepChoices.find((step) => months / step <= maxTicks) ?? 12;
    const first = new Date(domain.min);
    first.setDate(1);
    first.setHours(0, 0, 0, 0);
    const ticks: number[] = [];
    const current = new Date(first.getTime());
    while (current.getTime() <= domain.max) {
      ticks.push(current.getTime());
      current.setMonth(current.getMonth() + stepMonths, 1);
    }
    return ticks;
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const spanDays = domain.span / dayMs;
  const stepChoices = [1, 2, 3, 5, 7, 14, 21, 30];
  const stepDays = stepChoices.find((step) => spanDays / step <= maxTicks) ?? 30;
  const first = new Date(domain.min);
  first.setHours(0, 0, 0, 0);
  const ticks: number[] = [];
  const current = new Date(first.getTime());
  while (current.getTime() <= domain.max) {
    ticks.push(current.getTime());
    current.setDate(current.getDate() + stepDays);
  }
  return ticks;
};
