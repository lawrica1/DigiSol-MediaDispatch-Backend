/**
 * Cameroon public holidays (Calendar & Scheduler › Holidays & Events). Fixed dates and Easter-based dates are computed;
 * Islamic holidays move with the lunar calendar and are fixed by government decree each year, so they are seeded as
 * estimates that an admin confirms (research F12).
 */

export interface Holiday {
  date: string; // YYYY-MM-DD
  nameEn: string;
  nameFr: string;
  kind: 'holiday' | 'observance';
  estimated: boolean;
}

/** Western Easter Sunday (Anonymous Gregorian algorithm). */
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const plusDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

/** Estimated dates (end of Ramadan, Feast of the Sacrifice). Replace with the decree date once announced. */
export const ISLAMIC_ESTIMATES: Record<number, { fitr: string; adha: string }> = {
  2026: { fitr: '2026-03-20', adha: '2026-05-27' },
  2027: { fitr: '2027-03-09', adha: '2027-05-16' },
  2028: { fitr: '2028-02-26', adha: '2028-05-05' },
  2029: { fitr: '2029-02-14', adha: '2029-04-24' },
  2030: { fitr: '2030-02-04', adha: '2030-04-13' },
};

export function cameroonHolidays(year: number): Holiday[] {
  const fixed = (md: string, nameEn: string, nameFr: string, kind: Holiday['kind'] = 'holiday'): Holiday => ({
    date: `${year}-${md}`,
    nameEn,
    nameFr,
    kind,
    estimated: false,
  });
  const easter = easterSunday(year);
  const out: Holiday[] = [
    fixed('01-01', "New Year's Day", 'Jour de l’An'),
    fixed('02-11', 'Youth Day', 'Fête de la Jeunesse'),
    fixed('03-08', "International Women's Day", 'Journée internationale de la femme', 'observance'),
    {
      date: iso(plusDays(easter, -2)),
      nameEn: 'Good Friday',
      nameFr: 'Vendredi saint',
      kind: 'holiday',
      estimated: false,
    },
    fixed('05-01', 'Labour Day', 'Fête du Travail'),
    {
      date: iso(plusDays(easter, 39)),
      nameEn: 'Ascension Day',
      nameFr: 'Ascension',
      kind: 'holiday',
      estimated: false,
    },
    fixed('05-20', 'National Day', 'Fête nationale'),
    fixed('08-15', 'Assumption Day', 'Assomption'),
    fixed('12-25', 'Christmas Day', 'Noël'),
  ];
  const isl = ISLAMIC_ESTIMATES[year];
  if (isl)
    out.push(
      {
        date: isl.fitr,
        nameEn: 'End of Ramadan (Djouldé Soumaé)',
        nameFr: 'Fin du Ramadan (Djouldé Soumaé)',
        kind: 'holiday',
        estimated: true,
      },
      {
        date: isl.adha,
        nameEn: 'Feast of the Sacrifice (Eid al-Adha)',
        nameFr: 'Fête du Mouton (Tabaski)',
        kind: 'holiday',
        estimated: true,
      },
    );
  return out.sort((x, y) => x.date.localeCompare(y.date));
}
