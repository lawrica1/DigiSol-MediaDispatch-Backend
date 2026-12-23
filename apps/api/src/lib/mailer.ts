/** Mail lives in @md/publishing so the API (enqueue) and the worker (send) share one implementation. */
export {
  MemoryMailer,
  QueueMailer,
  SmtpMailer,
  sendInBackground,
  type MailMessage,
  type Mailer,
} from '@md/publishing';
