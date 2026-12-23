# Failure test: worker and Redis killed while publishing (sub-phase 3.7)

**Result: passed** on 13 December 2026 (`infra/load/chaos.sh`, run 2). Raw output in `docs/verification/3.7/chaos/`.

| Check                                                          | Result                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------- |
| Posts lost                                                     | **0** of 2,000 (every post ended as published)          |
| Posts recorded as published twice                              | **0**                                                   |
| Platform post ids shared by two posts (a second platform post) | **0**                                                   |
| Posts whose worker died during the platform call               | 4, released after the 15-minute lock and published once |

## What happened

2,000 posts were scheduled for 04:54:00 UTC (sandbox platforms, sample data, fresh database).

| Time (UTC) | Event                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| 04:54:00   | Publishing starts                                                                                       |
| 04:54:06   | 518 published: the worker is killed with SIGKILL (no clean shutdown) in the middle of publishing        |
| 04:54:16   | Still 518: nothing is published while no worker runs. A new worker is started                           |
| 04:54:27   | 1,299 published: Redis is killed with SIGKILL, losing every queue entry since its last save             |
| 04:54:43   | 1,308 published (posts already in progress finish). Redis is started again                              |
| 04:55:09   | 1,996 published. 4 posts are marked "publishing": their worker died during the platform call            |
| 05:09:22   | The reconcile task releases the 4 posts after the 15-minute lock and they are published. 2,000 of 2,000 |

## How the system recovered

- **Worker killed:** jobs live in PostgreSQL (`publish_jobs`); Redis holds only the triggers. The new worker picked
  up every trigger that was still queued. The four jobs that were mid-call kept their lock until it expired; the
  reconcile task then marked them "worker stopped during the attempt" (ambiguous) and queued them again.
- **Ambiguous retry, never twice:** before publishing an ambiguous job again, the worker asks the platform for a post
  made by the earlier attempt (`findExisting`: Facebook, Instagram, Threads, LinkedIn, Pinterest, YouTube and Google
  Business Profile, with recorded tests). Platforms with no such lookup (X, Telegram, TikTok, WhatsApp) hold the post for a
  person to confirm instead (runbook R6).
- **Redis killed:** queue entries since the last save were lost. Every post still reached a final state, because
  the reconcile task re-queues any due job whose trigger is gone (every minute, from the database).

## Limits of this test

- The sandbox platforms live inside the worker process, so the new worker's sandbox could not "remember" a post the
  killed worker had sent; for the 4 interrupted posts the lookup found nothing and the post was sent again to the
  sandbox. Against a real platform the lookup finds the earlier post and the job is closed without a second post.
  The duplicate check above is therefore a check of MediaDispatch's own records and platform ids.
- Recovery of interrupted posts waits for the 15-minute lock on purpose: a shorter lock could release a job whose
  worker is only slow, which is the case that causes double posts.
- Run 1 (`docs/verification/3.7/chaos-run1/`) had the same outcome (2,000 published, 0 lost). Its duplicate counter
  wrongly grouped the post-level events, which have no version, and reported 1; the counter was corrected and the
  platform-id check added before run 2.
