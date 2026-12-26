/**
 * Email transport boundary (issue #364).
 *
 * Every notification goes through an `EmailTransport`. Local development
 * uses the log-only transport (nothing leaves the process); a deployment can
 * set EMAIL_TRANSPORT=http with EMAIL_WEBHOOK_URL to forward the same JSON
 * message to an email provider adapter.
 */
import { config } from "../config.js";

export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: string;
}

export interface OutboundEmail {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
}

export interface EmailTransport {
  send(message: OutboundEmail): Promise<void>;
}

/** Log-only development transport. Keeps every sent message in `sent` so
 * tests and local inspection can verify content without a network call. */
export class LogEmailTransport implements EmailTransport {
  readonly sent: OutboundEmail[] = [];
  constructor(private readonly logger: (line: string) => void = (line) => console.info(line)) {}

  async send(message: OutboundEmail): Promise<void> {
    this.sent.push(message);
    this.logger(
      `[email:log] ${JSON.stringify({
        to: message.to,
        from: message.from,
        subject: message.subject,
        headers: message.headers ?? {},
        attachments: (message.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType })),
        text: message.text,
      })}`,
    );
  }
}

/** HTTP forward transport: POSTs the message JSON to EMAIL_WEBHOOK_URL,
 * optionally signed with EMAIL_WEBHOOK_SECRET in `x-pactly-email-secret`. */
export class HttpEmailTransport implements EmailTransport {
  constructor(
    private readonly url: string,
    private readonly secret: string = "",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: OutboundEmail): Promise<void> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.secret) headers["x-pactly-email-secret"] = this.secret;
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    });
    if (!response.ok) {
      throw new Error(`Email transport failed with HTTP ${response.status}`);
    }
  }
}

export function createEmailTransport(options: {
  transport?: string;
  webhookUrl?: string;
  webhookSecret?: string;
} = {}): EmailTransport {
  const mode = (options.transport ?? config.emailTransport).toLowerCase();
  if (mode === "http") {
    const url = options.webhookUrl ?? config.emailWebhookUrl;
    if (!url) {
      throw new Error("EMAIL_TRANSPORT=http requires EMAIL_WEBHOOK_URL");
    }
    return new HttpEmailTransport(url, options.webhookSecret ?? config.emailWebhookSecret);
  }
  return new LogEmailTransport();
}
