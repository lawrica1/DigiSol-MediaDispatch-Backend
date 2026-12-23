# ADR 0005: Web shell: Next.js App Router, next-intl, shadcn-style components, strict CSP
Status: Accepted (3.1)

**Decision.** Next.js 16.5 App Router with `[locale]` routes (EN/FR via next-intl, French labels for all 22 modules and 132 tabs kept in `scripts/gen-messages.py`), Tailwind 4 with the design-pack tokens (light and dark), shadcn/ui-pattern components in `src/components/ui`. Each module tab has its own URL (`/en/team/users`) generated from `@md/core` MODULES, the same list the API's RBAC uses, so navigation and permissions cannot drift. Per-request CSP nonce with `strict-dynamic` from `src/proxy.ts`. Low-bandwidth mode drops web fonts, images and animation and is remembered in a cookie.
**Deviation from the design pack.** Three colour tokens were darkened slightly to pass WCAG AA at small sizes (ink-faint #5f6873, ok #276b43, warn #8a5508); brand navy and blue are unchanged and blue is never used for text.
**Consequences.** Screens not yet built show an honest placeholder naming their sub-phase; axe runs on every module in light and dark.
