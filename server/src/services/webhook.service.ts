import crypto from 'node:crypto';
import { WebhookRepository } from '../repositories/webhook.repository.js';
import { WebhookDelivery, WebhookSubscription } from '../../../shared/types.js';
import { createSafeFetch, type Resolver } from '../lib/safeFetch.js';
import { rootLogger, safeUrlForLog, type Logger } from '../lib/logger.js';
import { urlProblem, type HostRule } from '../lib/ssrf.js';

export interface WebhookServiceOptions {
  /** Replaced in tests. The default refuses private destinations, see lib/safeFetch.ts. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Most bytes of a receiver's reply that are read before the rest is dropped. */
  maxResponseBytes?: number;
  /** Private hosts, addresses or ranges the operator allows on purpose. */
  allowedHosts?: HostRule[];
  /** Name resolver used by the default fetch; replaced in tests. */
  resolve?: Resolver;
  logger?: Logger;
}

export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;

/** Reads at most `limit` bytes of a response and stops the transfer when the receiver sends more. */
export async function readCappedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, limit));
}

export class WebhookService {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly allowedHosts: HostRule[];
  private readonly logger: Logger;
  private pending = new Set<Promise<unknown>>();

  constructor(
    private webhookRepo: WebhookRepository,
    options: WebhookServiceOptions = {}
  ) {
    this.allowedHosts = options.allowedHosts ?? [];
    this.fetchImpl = options.fetchImpl ?? createSafeFetch({ rules: this.allowedHosts, resolve: options.resolve });
    this.timeoutMs = options.timeoutMs ?? 6000;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.logger = (options.logger ?? rootLogger).child({ component: 'webhooks' });
  }

  /** Why a subscription URL may not be used, or null. Checked when a subscription is created and again before every delivery. */
  urlProblem(raw: string): string | null {
    try {
      return urlProblem(new URL(raw), this.allowedHosts);
    } catch {
      return 'must be a valid http or https URL';
    }
  }

  /** Resolves once every delivery started by dispatchJobEvent has been recorded. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  generateSignature(payloadString: string, secret: string): string {
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(payloadString, 'utf8');
    return `sha256=${hmac.digest('hex')}`;
  }

  verifySignature(payloadString: string, secret: string, headerSignature: string): boolean {
    const expected = this.generateSignature(payloadString, secret);
    const a = Buffer.from(expected);
    const b = Buffer.from(headerSignature);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async deliver(subscription: WebhookSubscription, event: string, payload: Record<string, unknown>): Promise<WebhookDelivery> {
    const payloadString = JSON.stringify({
      id: crypto.randomUUID(),
      event,
      created_at: new Date().toISOString(),
      data: payload,
    });

    const signature = this.generateSignature(payloadString, subscription.secret);
    const startTime = Date.now();
    let statusCode = 500;
    let responseBody = '';

    try {
      const blocked = this.urlProblem(subscription.url);
      if (blocked) throw new Error(`Blocked: url ${blocked}`);
      const response = await this.fetchImpl(subscription.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'FlowQueue-WebhookDispatcher/1.0',
          'X-FlowQueue-Event': event,
          'X-FlowQueue-Signature': signature,
          'X-FlowQueue-Delivery': crypto.randomUUID(),
        },
        body: payloadString,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      statusCode = response.status;
      responseBody = (await readCappedText(response, this.maxResponseBytes)).slice(0, 500);
    } catch (err: any) {
      statusCode = 504;
      responseBody = `Delivery error: ${err.message || String(err)}`.slice(0, 500);
    }

    const durationMs = Date.now() - startTime;

    return this.webhookRepo.recordDelivery({
      subscription_id: subscription.id,
      event,
      payload: JSON.parse(payloadString),
      status_code: statusCode,
      signature,
      duration_ms: durationMs,
      response_body: responseBody,
    });
  }

  async dispatchJobEvent(event: string, jobData: Record<string, unknown>): Promise<void> {
    const subscriptions = this.webhookRepo.listSubscriptions().filter((sub) => sub.is_active && sub.events.includes(event));

    for (const sub of subscriptions) {
      // Single attempt, fired in the background. The outcome is logged in
      // webhook_deliveries; a failed delivery is not retried.
      const delivery = this.deliver(sub, event, jobData)
        .catch((err) => {
          // Only the host and path are logged: the URL may carry a token and the secret is never logged.
          this.logger.error({ err, subscription_id: sub.id, target: safeUrlForLog(sub.url) }, 'webhook delivery could not be recorded');
        })
        .finally(() => this.pending.delete(delivery));
      this.pending.add(delivery);
    }
  }
}
