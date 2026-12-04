import { DateTime } from 'luxon';

/** Horloge injectable : toutes les dates "maintenant" passent par ici, pour pouvoir tester le scheduler. */
export interface Clock {
  now(): DateTime;
}

export function systemClock(zone: string): Clock {
  return { now: () => DateTime.now().setZone(zone) };
}

/** Horloge figée ou avançable à la main, pour les tests. */
export class FakeClock implements Clock {
  constructor(private current: DateTime) {}
  now(): DateTime {
    return this.current;
  }
  set(dt: DateTime): void {
    this.current = dt;
  }
  advance(dur: Parameters<DateTime['plus']>[0]): void {
    this.current = this.current.plus(dur);
  }
}

/** Format de stockage en base : ISO 8601 en UTC, comparable comme une chaîne. */
export function toDbDate(dt: DateTime): string {
  const iso = dt.toUTC().toISO({ suppressMilliseconds: false });
  if (!iso) throw new Error(`Date invalide : ${dt.invalidExplanation ?? 'inconnue'}`);
  return iso;
}

export function fromDbDate(s: string, zone: string): DateTime {
  return DateTime.fromISO(s, { zone: 'utc' }).setZone(zone);
}
