import type { IncomingMessage } from 'node:http';

/**
 * `verifyClient` for the loopback WebSocket: refuse any upgrade request that
 * carries an `Origin` header.
 *
 * A browser sends `Origin` on every WebSocket it opens and a page cannot
 * remove it; the local tools this daemon is for do not send one. The token
 * still decides who is authenticated. This stops a web page the user happens
 * to have open from opening a WebSocket to the listener, so it cannot hold
 * one open or try tokens. It does not hide the listener: a page's plain HTTP
 * request to the port is still answered, with 426, by the HTTP server
 * underneath.
 *
 * Every value is refused, `null` and the empty string included: there is no
 * list of allowed origins to get wrong. A program that is not a browser can
 * leave the header out, so this is no defence against local software.
 */
export function verifyLoopbackClient(
  info: { req: Pick<IncomingMessage, 'headers'> },
  done: (allowed: boolean, code?: number, message?: string) => void,
): void {
  const { headers } = info.req;
  if (headers.origin !== undefined || headers['sec-websocket-origin'] !== undefined) {
    done(false, 403, 'Forbidden');
    return;
  }
  done(true);
}
