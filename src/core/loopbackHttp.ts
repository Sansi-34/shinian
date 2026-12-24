import { randomInt } from 'node:crypto';

/**
 * A custom OS ephemeral range can include ports blocked by Fetch, e.g. 6000.
 * For a dynamic loopback listener, bind directly in IANA's dynamic range. Never
 * probe a port and release it before binding, and never retry a user-selected port.
 * https://fetch.spec.whatwg.org/#port-blocking
 * https://www.iana.org/assignments/service-names-port-numbers/
 */
export async function listenForHttp(
  host: string,
  port: number,
  bind: (address: { host: string; port: number }) => Promise<unknown>,
): Promise<void> {
  const dynamic = port === 0 && (host === '127.0.0.1' || host === '::1' || host === 'localhost');
  for (let attempt = 1; ; attempt++) {
    try {
      await bind({ host, port: dynamic ? randomInt(49_152, 65_536) : port });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (!dynamic || attempt >= 16 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw err;
    }
  }
}
