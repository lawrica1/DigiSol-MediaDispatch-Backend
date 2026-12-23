# ADR 0007: Mail never blocks or fails the unauthenticated flows
Status: Accepted (3.1); queue in 3.2

**Context.** A mail outage made "forgot password" return 500 for real accounts and 202 for unknown ones, which reveals who has an account.
**Decision.** Sign-up, verification, magic-link, reset and invitation emails are sent in the background (`sendInBackground`), failures logged. In 3.2 this moves onto the BullMQ mail queue with retries and a delivery log (Notifications › Delivery Log).
**Consequences.** Same response and timing whether or not the address exists; mail problems show in logs and, from 3.2, in the delivery log.
