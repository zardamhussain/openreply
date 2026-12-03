// Return every instant matching the selected wall time, including both sides of a DST fold.
export function scheduledInstants(local: string, timezone: string): Date[] {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local)) return [];
  const wall = Date.parse(local + ":00Z");
  if (!Number.isFinite(wall)) return [];
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const render = (instant: number) =>
    formatter.format(instant).replace(" ", "T");
  const candidates = new Set<number>();
  for (const days of [-1, 0, 1]) {
    const sample = wall + days * 86400000;
    const offset = Date.parse(render(sample) + ":00Z") - sample;
    if (render(wall - offset) === local) candidates.add(wall - offset);
  }
  return [...candidates]
    .sort((a, b) => a - b)
    .map((instant) => new Date(instant));
}
