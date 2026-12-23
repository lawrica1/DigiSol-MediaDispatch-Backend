/**
 * Channel token vault: OAuth tokens are sealed with AES-256-GCM under the tenant's data key, which is itself
 * wrapped by the master key kept outside the database (envelope encryption). The AAD binds each
 * ciphertext to its channel, so a token copied to another row does not decrypt.
 */
import { openJson, sealJson, type KeyRing } from '@md/core/crypto';
import type { ChannelAuth } from '@md/connectors';
import type { TenantTx } from '@md/db';

/** The tenant data key (created on first use), for sealing tenant secrets: channel tokens, provider keys. */
export async function dataKey(
  tx: TenantTx,
  keys: KeyRing,
  tenantId: string,
): Promise<{ key: Buffer; version: number }> {
  const row = await tx.tenantKey.findUnique({ where: { tenantId } });
  if (row) return { key: keys.unwrap(tenantId, row.encryptedKey), version: row.keyVersion };
  const fresh = keys.newDataKey(tenantId);
  // Two first connections at once: the unique primary key keeps one; re-read to use the winner.
  await tx.tenantKey.upsert({
    where: { tenantId },
    update: {},
    create: { tenantId, encryptedKey: fresh.wrapped },
  });
  const stored = await tx.tenantKey.findUniqueOrThrow({ where: { tenantId } });
  return { key: keys.unwrap(tenantId, stored.encryptedKey), version: stored.keyVersion };
}

export async function storeChannelAuth(
  tx: TenantTx,
  keys: KeyRing,
  tenantId: string,
  channelId: string,
  auth: ChannelAuth,
) {
  const { key, version } = await dataKey(tx, keys, tenantId);
  const s = sealJson(key, auth, `channel:${channelId}`);
  const data = {
    ciphertext: new Uint8Array(s.ciphertext),
    iv: new Uint8Array(s.iv),
    authTag: new Uint8Array(s.authTag),
    keyVersion: version,
  };
  await tx.channelToken.upsert({
    where: { channelId },
    update: data,
    create: { tenantId, channelId, ...data },
  });
}

export async function loadChannelAuth(
  tx: TenantTx,
  keys: KeyRing,
  tenantId: string,
  channelId: string,
): Promise<ChannelAuth> {
  const row = await tx.channelToken.findUnique({ where: { channelId } });
  if (!row) throw new Error('channel has no stored token');
  const { key } = await dataKey(tx, keys, tenantId);
  return openJson<ChannelAuth>(
    key,
    { ciphertext: Buffer.from(row.ciphertext), iv: Buffer.from(row.iv), authTag: Buffer.from(row.authTag) },
    `channel:${channelId}`,
  );
}
