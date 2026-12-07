export const HOSTED_TEAM_PLAN = "hosted_team";
export const HOSTED_BUSINESS_PLAN = "hosted_business";

export function isHostedProductPlan(key: string | null | undefined): boolean {
  return key === HOSTED_TEAM_PLAN || key === HOSTED_BUSINESS_PLAN;
}

export function hostedMonthlyWindow(from: string, until: string, now: Date, graceUntil?: Date) {
  const start = new Date(from);
  const end = new Date(until);
  if (!(start < end && start <= now && now < (graceUntil ?? end))) return null;
  const reference = now < end ? now : new Date(end.getTime() - 1);
  const boundary = (offset: number) => {
    const next = new Date(start);
    next.setUTCDate(1);
    next.setUTCMonth(start.getUTCMonth() + offset);
    const lastDay = new Date(next);
    lastDay.setUTCMonth(next.getUTCMonth() + 1, 0);
    next.setUTCDate(Math.min(start.getUTCDate(), lastDay.getUTCDate()));
    return next;
  };
  let month = (reference.getUTCFullYear() - start.getUTCFullYear()) * 12 + reference.getUTCMonth() - start.getUTCMonth();
  if (reference < boundary(month)) month -= 1;
  const next = boundary(month + 1);
  return { from: boundary(month).toISOString(), until: (graceUntil ?? (next < end ? next : end)).toISOString() };
}
