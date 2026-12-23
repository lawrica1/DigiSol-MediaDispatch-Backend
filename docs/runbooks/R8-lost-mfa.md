# R8 Lost sign-in factor

Applies when a person has lost their authenticator app or security key **and** their recovery codes. (With a recovery code they sign in themselves; each code works once and is stored as an argon2id hash.)

**Who can reset:** the organisation's Tenant Owner for its members; a Super Admin for a Tenant Owner. Nobody resets their own factor this way.

1. **Verify identity outside the app**: a video call where the person is recognised, or a call to the phone number on record plus a code sent to their registered email. Never reset on the strength of an email or chat message alone.
2. Record the request: who asked, how identity was checked, who approved. A second person (another owner or a Super Admin) approves for any account with the Tenant Owner or Super Admin role.
3. A Super Admin with server access runs the reset tool (one transaction; it removes the authenticator seed, security keys and recovery codes, ends every session, and writes `security.mfa_reset` to the audit log with the approver and reason):
   ```
   cd /opt/mediadispatch/infra/prod
   dc run --rm --no-deps migrate node dist/reset-mfa.js --email person@example.com \
     --by superadmin@example.com --reason "Identity checked on video call by <name>, approved by <name>"
   ```
   A Super Admin cannot reset their own factors; another Super Admin runs it.
4. Tell the person to sign in. Roles that require multi-factor sign-in (owners, admins, Super Admin) must set up a new authenticator app before they get in and receive new recovery codes. A Super Admin also registers a new security key before the console opens.
5. Check Security & Audit › Audit Log (or the Super Admin audit view) shows the reset and the new set-up.

Tested in `packages/db/test/reset-mfa.int.test.ts`. The ASVS checklist lists V6.4.4 as "partly met": identity proofing is a staffed step, not an automated flow.
