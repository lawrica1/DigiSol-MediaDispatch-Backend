/** Local SEO: the business name, address and phone must read the same everywhere (site, Google Business, branches). */
export interface Listing {
  source: string;
  name: string;
  address: string;
  phone: string;
  hours?: string | undefined;
  website?: string | undefined;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\b(sarl|sa|ltd|plc|inc)\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const phone = (s: string) => {
  const d = s.replace(/\D/g, '');
  return d.startsWith('237') ? d.slice(3) : d;
};

export function napConsistency(listings: Listing[]) {
  if (!listings.length)
    return {
      consistent: true,
      fields: { name: true, address: true, phone: true },
      missingHours: [] as string[],
      differences: [] as { field: string; source: string; value: string }[],
    };
  const base = listings[0]!;
  const differences: { field: string; source: string; value: string }[] = [];
  for (const l of listings.slice(1)) {
    if (norm(l.name) !== norm(base.name))
      differences.push({ field: 'name', source: l.source, value: l.name });
    if (norm(l.address) !== norm(base.address))
      differences.push({ field: 'address', source: l.source, value: l.address });
    if (phone(l.phone) !== phone(base.phone))
      differences.push({ field: 'phone', source: l.source, value: l.phone });
  }
  const has = (f: string) => !differences.some((d) => d.field === f);
  return {
    consistent: differences.length === 0,
    fields: { name: has('name'), address: has('address'), phone: has('phone') },
    missingHours: listings.filter((l) => !l.hours).map((l) => l.source),
    differences,
  };
}

/** Position change between two checks: positive = moved up. Null when either is out of range. */
export function rankChange(previous: number | null, current: number | null): number | null {
  if (previous === null || current === null) return null;
  return previous - current;
}
