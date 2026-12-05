// Client for the payment gateway (the simulator in dev and in the demo).
// Every call has a timeout: a slow gateway must never hang a request.
import { createHmac, timingSafeEqual } from 'node:crypto';

export type GatewayStatus =
  | { status: 'succeeded'; txnId: string }
  | { status: 'failed' | 'pending'; txnId?: string }
  | { status: 'not_found' };

export class GatewayClient {
  constructor(
    private baseUrl: string,
    private callbackUrl: string,
    private timeoutMs = 3_000,
  ) {}

  /** Ask the gateway to charge. Throws on timeout: the outcome is then UNKNOWN. */
  async createOrder(orderId: string, amountPaise: number): Promise<void> {
    const r = await fetch(`${this.baseUrl}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId, amountPaise, callbackUrl: this.callbackUrl }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) throw new Error(`gateway createOrder ${r.status}`);
  }

  /** The status query: our source of truth. */
  async getStatus(orderId: string): Promise<GatewayStatus> {
    const r = await fetch(`${this.baseUrl}/orders/${orderId}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (r.status === 404) return { status: 'not_found' };
    if (!r.ok) throw new Error(`gateway getStatus ${r.status}`);
    return (await r.json()) as GatewayStatus;
  }

  /** Idempotent on refundId: asking twice refunds once. */
  async refund(refundId: string, txnId: string, amountPaise: number): Promise<{ gatewayRefundId: string }> {
    const r = await fetch(`${this.baseUrl}/refunds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refundId, txnId, amountPaise }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) throw new Error(`gateway refund ${r.status}`);
    return (await r.json()) as { gatewayRefundId: string };
  }
}

/** Verify the HMAC-SHA256 signature the gateway puts on callbacks. */
export function verifySignature(secret: string, rawBody: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
