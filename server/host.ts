import { signPayload } from '../core/hash.ts';
import { TenantHost } from '../core/host.ts';

/** Adds real HTTP webhook delivery, used when the operator sets METERLY_WEBHOOK_URL. */
export class ServerHost extends TenantHost {
  async deliverDue(): Promise<number> {
    const due = await this.serial(async () => {
      const e = await this.fresh();
      const t = e.tenant;
      if (t.webhookMode !== 'http') return [];
      return e.deliveries
        .by('status', 'pending')
        .filter((d) => d.nextAt! <= t.now)
        .slice(0, 20)
        .map((d) => ({ id: d.id, body: d.body, url: t.webhookUrl, signature: signPayload(t.webhookSecret, d.body, t.now) }));
    });
    for (const d of due) {
      const status = await fetch(d.url, {
        method: 'POST', body: d.body, redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', 'meterly-signature': d.signature },
      }).then((r) => r.status, () => 0);
      await this.command((e) => e.recordDelivery(d.id, status, d.signature));
    }
    return due.length;
  }
}
