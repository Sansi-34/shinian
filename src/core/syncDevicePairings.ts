import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

const TTL = 5 * 60 * 1000;
const MAX_FAILURES = 5;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

type Invitation = { pairingId: string; expiresAt: number; digest: Buffer; remaining: number };

function digest(code: string): Buffer {
  return createHash('sha256').update(code.toUpperCase().replace(/[\s-]/g, '')).digest();
}

function publicInfo({ pairingId, expiresAt }: Invitation) {
  return { pairingId, expiresAt };
}

/** 单实例、按工作空间与主人隔离。重启失效，兑换检查和消费之间没有异步间隙。 */
export class DevicePairings {
  private readonly pending = new Map<string, Invitation>();

  constructor(private readonly now: () => number = Date.now) {}

  private active(key: string) {
    const entry = this.pending.get(key);
    if (entry && entry.expiresAt > this.now()) return entry;
    this.pending.delete(key);
    return undefined;
  }

  current(key: string) {
    const entry = this.active(key);
    return entry ? publicInfo(entry) : null;
  }

  issue(key: string) {
    for (const id of this.pending.keys()) this.active(id);
    const code = Array.from({ length: 3 }, () =>
      Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''),
    ).join('-');
    const entry = { pairingId: randomUUID(), expiresAt: this.now() + TTL, digest: digest(code), remaining: MAX_FAILURES };
    this.pending.set(key, entry);
    return { ...publicInfo(entry), code };
  }

  cancel(key: string, pairingId: string): boolean {
    return this.active(key)?.pairingId === pairingId && this.pending.delete(key);
  }

  redeem(key: string, code: string): 'invalid' | 'locked' | 'accepted' {
    const entry = this.active(key);
    if (!entry) return 'invalid';
    if (!timingSafeEqual(entry.digest, digest(code))) {
      if (--entry.remaining > 0) return 'invalid';
      this.pending.delete(key);
      return 'locked';
    }
    this.pending.delete(key);
    return 'accepted';
  }
}
