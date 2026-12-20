import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { addressProblem, urlProblem, type HostRule } from './ssrf.js';

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;
export type Resolver = (hostname: string, options: dns.LookupAllOptions, callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

export interface SafeFetchOptions {
  rules: HostRule[];
  /** Replaced in tests; the real resolver is dns.lookup. */
  resolve?: Resolver;
}

const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * A fetch for webhook delivery that cannot be turned against the network the server sits in.
 *
 * The address check happens in the socket's own lookup, on the addresses the connection will
 * really use, so a name that answers with a public address first and a private one later is
 * refused, and there is no gap between checking and connecting. Redirects are not followed.
 */
export function createSafeFetch(options: SafeFetchOptions): typeof fetch {
  const resolve: Resolver = options.resolve ?? ((host, opts, cb) => dns.lookup(host, opts, cb as never));

  const lookup = (hostname: string, lookupOptions: dns.LookupOptions | LookupCallback, callback?: LookupCallback) => {
    const done = (typeof lookupOptions === 'function' ? lookupOptions : callback) as LookupCallback;
    const wantsAll = typeof lookupOptions === 'object' && lookupOptions.all === true;
    resolve(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return done(err);
      if (addresses.length === 0) return done(new Error(`Blocked: ${hostname} did not resolve to an address`));
      for (const entry of addresses) {
        if (addressProblem(hostname, entry.address, options.rules)) {
          return done(new Error(`Blocked: ${hostname} resolves to a private, loopback or link-local address`));
        }
      }
      if (wantsAll) return done(null, addresses);
      return done(null, addresses[0].address, addresses[0].family);
    });
  };

  return ((input: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((resolveResponse, reject) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const problem = urlProblem(url, options.rules);
      if (problem) return reject(new Error(`Blocked: url ${problem}`));

      const transport = url.protocol === 'https:' ? https : http;
      const request = transport.request(
        url,
        {
          method: init.method ?? 'GET',
          headers: { ...(init.headers as Record<string, string> | undefined), Connection: 'close' },
          lookup: lookup as never,
          agent: false,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599) {
            res.destroy();
            return reject(new Error(`Unexpected response status ${status}`));
          }
          if (NO_BODY_STATUSES.has(status)) {
            res.resume();
            return resolveResponse(new Response(null, { status }));
          }
          resolveResponse(new Response(Readable.toWeb(res) as ReadableStream, { status }));
        }
      );
      request.on('error', reject);
      request.end(init.body as string | undefined);
    })) as typeof fetch;
}
