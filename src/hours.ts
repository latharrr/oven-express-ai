// OPEN_HOURS: "11:00-23:00", several ranges "11:00-15:00,18:00-02:00" (overnight ok), or "24h".
export function isOpen(spec: string, timeZone: string, at = new Date()): boolean {
  if (spec.trim().toLowerCase() === '24h') return true;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const now = Number(parts.find((p) => p.type === 'hour')!.value) * 60 + Number(parts.find((p) => p.type === 'minute')!.value);
  return spec.split(',').some((range) => {
    const m = range.trim().match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!m) throw new Error(`Bad OPEN_HOURS range "${range}"`);
    const from = +m[1] * 60 + +m[2];
    const to = +m[3] * 60 + +m[4];
    return from <= to ? now >= from && now < to : now >= from || now < to;
  });
}
