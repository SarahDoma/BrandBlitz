// Transactional email (#1480).
//
// Sending goes through an injectable transport so jobs can be tested without a
// provider. The production transport posts JSON to an HTTP email API and only
// resolves when the provider accepts the message. It is configured with
// MAIL_API_URL, MAIL_API_KEY and MAIL_FROM; without them sending fails loudly
// (callers must not treat an unsent message as delivered).

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailTransport {
  /** Resolves once the provider has accepted the message; rejects otherwise. */
  send(message: MailMessage): Promise<void>;
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super("Email transport is not configured (MAIL_API_URL, MAIL_API_KEY, MAIL_FROM)");
    this.name = "MailNotConfiguredError";
  }
}

export class MailDeliveryError extends Error {
  constructor(public readonly status: number) {
    super(`Email provider rejected the message (HTTP ${status})`);
    this.name = "MailDeliveryError";
  }
}

export class HttpMailTransport implements MailTransport {
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async send(message: MailMessage): Promise<void> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        from: this.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      }),
    });
    if (!response.ok) {
      throw new MailDeliveryError(response.status);
    }
  }
}

let override: MailTransport | null = null;

/** Replaces the transport, for tests or an alternative provider. Pass null to reset. */
export function setMailTransport(transport: MailTransport | null): void {
  override = transport;
}

export function getMailTransport(): MailTransport {
  if (override) return override;
  const url = process.env.MAIL_API_URL;
  const apiKey = process.env.MAIL_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!url || !apiKey || !from) {
    throw new MailNotConfiguredError();
  }
  return new HttpMailTransport(url, apiKey, from);
}
