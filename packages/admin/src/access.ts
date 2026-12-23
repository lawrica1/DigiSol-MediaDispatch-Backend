/** Network checks for the Super Admin console: a CIDR allowlist and Cloudflare Access JWT claims. */
import { BlockList, isIP } from 'node:net';

export function parseCidrs(list: string): BlockList {
  const bl = new BlockList();
  for (const raw of list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [addr, bits] = raw.split('/');
    const family = isIP(addr ?? '');
    if (!family) throw new Error(`bad CIDR ${raw}`);
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) bl.addAddress(addr!, type);
    else {
      const n = Number(bits);
      if (!Number.isInteger(n) || n < 0 || n > (family === 6 ? 128 : 32)) throw new Error(`bad CIDR ${raw}`);
      bl.addSubnet(addr!, n, type);
    }
  }
  return bl;
}

export function ipAllowed(bl: BlockList, ip: string | undefined): boolean {
  if (!ip) return false;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1];
  const addr = v4 ?? ip;
  const family = isIP(addr);
  if (!family) return false;
  return bl.check(addr, family === 6 ? 'ipv6' : 'ipv4');
}

/** Cloudflare Access settings derived from the team domain (e.g. digisol.cloudflareaccess.com). */
export function cfAccessSettings(teamDomain: string): { issuer: string; certsUrl: string } {
  const host = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(host))
    throw new Error('CF_ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com');
  return { issuer: `https://${host}`, certsUrl: `https://${host}/cdn-cgi/access/certs` };
}
