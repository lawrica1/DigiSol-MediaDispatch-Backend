import nodemailer, { type Transporter } from 'nodemailer';
import type { Queues } from './queues.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Logical template name, kept in the delivery log. */
  template: string;
}

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

interface Log {
  info(o: object, m: string): void;
  error(o: object, m: string): void;
}

/** SMTP mailer (production: a transactional provider over SMTP with TLS). Used by the worker's mail queue. */
export class SmtpMailer implements Mailer {
  readonly #t: Transporter;
  constructor(
    url: string,
    private readonly from: string,
    private readonly log: Log,
  ) {
    this.#t = nodemailer.createTransport(url);
  }
  async send(msg: MailMessage): Promise<void> {
    try {
      await this.#t.sendMail({
        from: this.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
      });
      this.log.info({ template: msg.template }, 'mail sent');
    } catch (err) {
      this.log.error({ err, template: msg.template }, 'mail send failed');
      throw err;
    }
  }
}

/** Keeps messages in memory; used in development without SMTP and by tests to read magic links and invitations. */
export class MemoryMailer implements Mailer {
  readonly outbox: MailMessage[] = [];
  async send(msg: MailMessage): Promise<void> {
    this.outbox.push(msg);
  }
  last(to?: string): MailMessage | undefined {
    return [...this.outbox].reverse().find((m) => !to || m.to === to);
  }
}

/**
 * Puts mail on the BullMQ mail queue (5 attempts, exponential backoff) so a provider outage delays mail instead of
 * losing it. If Redis itself is down the message is sent directly, so sign-in links still go out.
 */
export class QueueMailer implements Mailer {
  constructor(
    private readonly queues: Pick<Queues, 'mail'>,
    private readonly fallback: Mailer,
    private readonly log: Log,
  ) {}
  async send(msg: MailMessage): Promise<void> {
    try {
      await this.queues.mail.add(msg.template, msg);
    } catch (err) {
      this.log.error({ err, template: msg.template }, 'mail queue unavailable, sending directly');
      await this.fallback.send(msg);
    }
  }
}

/**
 * Sends without making the caller wait or fail. Used by the unauthenticated flows (sign-up, verify, magic link,
 * reset), so a mail problem never turns "always 202" into a 500 that would reveal which addresses have accounts.
 */
export function sendInBackground(
  mailer: Mailer,
  msg: MailMessage,
  log: { error: (o: object, m: string) => void },
): void {
  mailer
    .send(msg)
    .catch((err: unknown) => log.error({ err, template: msg.template }, 'background mail failed'));
}
