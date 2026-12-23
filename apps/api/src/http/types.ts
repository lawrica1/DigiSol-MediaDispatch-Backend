import type { Permission, Role } from '@md/core';
import type { AccessClaims } from '../lib/jwt.js';

export interface AuthInfo extends AccessClaims {
  /** how the request authenticated */
  via: 'cookie' | 'bearer' | 'api_key';
  /** set when an organisation API key (mdk_) or a personal access token (mdp_) authenticated the request */
  key?: { id: string; kind: 'org' | 'personal'; scopes: Permission[]; workspaceId: string | null };
  /** set during a read-only Super Admin impersonation session */
  imp?: { id: string; expiresAt: Date };
}

export interface TenantScope {
  tenantId: string;
  workspaceId: string | undefined;
  roles: Role[];
  /** true when the caller holds a tenant-wide role (or is Super Admin) rather than only workspace roles */
  tenantWide: boolean;
  /** API key scopes; when set, a permission also needs to be one of them */
  keyScopes?: ReadonlySet<Permission>;
  /** organisation key: no person behind it, so the scopes alone decide */
  keyOnly?: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthInfo;
      scope?: TenantScope;
    }
  }
}
