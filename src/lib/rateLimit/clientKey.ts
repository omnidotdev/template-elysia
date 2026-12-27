import { clientIpKey } from "@omnidotdev/providers";

import { refundingRateLimit } from "./refundingRateLimit";

/**
 * Proxies in front of the API that write `x-forwarded-for`: every public host
 * reaches the API through the Fractal edge, which replaces the header with
 * the one client address it saw (Cloudflare's `cf-connecting-ip` when the
 * connection comes from Cloudflare, otherwise the connection's own)
 */
const TRUSTED_PROXY_HOPS = 1;

/** The part of a Bun server the key needs */
interface SocketSource {
  requestIP(request: Request): { address: string } | null;
}

/**
 * A rate limiter's bucket key: the client address from the proxy's
 * `x-forwarded-for`, at the configured hop count. The socket peer is the
 * ingress, so keying on it would put every caller in one shared bucket. Only
 * `x-forwarded-for` is read, the header the providers helper keys on. With no
 * forwarded header (an in-cluster call), the socket address is the caller.
 * @param request - The request.
 * @param server - The server, for the socket address fallback.
 * @param trustedProxyHops - Proxies in front of the API that append to
 * `x-forwarded-for`; 0 keys on the socket address.
 * @returns The client address prefixed `ip:` ("ip:unknown" when there is none).
 */
export const rateLimitKey = (
  request: Request,
  server: SocketSource | null | undefined,
  trustedProxyHops: number = TRUSTED_PROXY_HOPS,
): string =>
  clientIpKey({
    headers: request.headers,
    socketIp: server?.requestIP(request)?.address,
    trustedProxyHops,
  });

/** The global rate limiter: 100 requests a minute for each client */
export const globalRateLimit = () =>
  refundingRateLimit({
    max: 100,
    duration: 60_000,
    // the client the proxy recorded, never the ingress itself
    generator: (request, server) => rateLimitKey(request, server),
  });
