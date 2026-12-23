// Outgoing mail. There is no mail provider: the only transport prints the message to the process log ("console mail"),
// which is how an invite or reset link reaches a person in development. The body holds a secret link, so this is the one
// place that logs one on purpose (ADR D87); nothing else may.
import { logger } from './logger.js';

/** @typedef {{ to: string, subject: string, text: string }} Mail */
/** @typedef {{ send(mail: Mail): Promise<void> }} Mailer */

/** @returns {Mailer} */
export function createConsoleMailer() {
  return {
    async send(mail) {
      logger.info({ mail }, `console mail to ${mail.to}: ${mail.subject}`);
    },
  };
}

/** A mailer that keeps what it was asked to send, for tests. @returns {Mailer & { outbox: Mail[] }} */
export function createOutboxMailer() {
  /** @type {Mail[]} */
  const outbox = [];
  return {
    outbox,
    async send(mail) {
      outbox.push(mail);
    },
  };
}
