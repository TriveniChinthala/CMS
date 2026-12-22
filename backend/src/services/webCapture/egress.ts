/**
 * SSRF guard for web capture: a URL check for the submitted address, and a
 * loopback-only forward proxy that headless Chrome sends ALL its traffic
 * through. Every hop (navigation, redirect, sub-resource, CONNECT tunnel) is
 * resolved here, every resolved address must be public, and the proxy then
 * connects to the address it checked, so DNS cannot be re-asked in between.
 */
import net from "node:net";
import http from "node:http";
import dns from "node:dns/promises";
import type { Duplex } from "node:stream";

export class WebCaptureError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = "WebCaptureError";
  }
}

export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

export interface EgressProxy {
  port: number;
  refused: string[];
  /** Hosts whose upstream connection failed (dead host, closed port, reset); bounded like `refused`. */
  unreachable: string[];
  close(): Promise<void>;
}

const MAX_URL_LENGTH = 2048;
const IDLE_TIMEOUT_MS = 60_000;
// A hostile page can trigger endless refusals; keep the log bounded.
const MAX_REFUSED = 50;
const MAX_REFUSED_LENGTH = 200;

const blockList = new net.BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockList.addSubnet(net4, prefix, "ipv4");
// IPv6 ranges that embed or translate to IPv4 (IPv4-compatible ::/96, which also
// covers :: and ::1; NAT64 64:ff9b::/96 and 64:ff9b:1::/48; 6to4 2002::/16) are
// blocked outright rather than decoded. fec0::/10 is deprecated site-local.
for (const [net6, prefix] of [
  ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16],
  ["fc00::", 7], ["fec0::", 10], ["fe80::", 10], ["ff00::", 8],
] as const) blockList.addSubnet(net6, prefix, "ipv6");

/** True for anything that is not a public unicast address, including non-IPs (fail closed). */
export function isBlockedAddress(ip: string): boolean {
  try {
    const family = net.isIP(ip);
    if (family === 4) return blockList.check(ip, "ipv4");
    if (family !== 6) return true;
    // IPv4-mapped (::ffff:0:0/96) is judged as the embedded IPv4. The URL
    // parser canonicalises every spelling to "[::ffff:hhhh:hhhh]"; zone ids
    // (fe80::1%eth0) make it throw, which lands in the catch below.
    const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(new URL(`http://[${ip}]/`).hostname);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      return blockList.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
    }
    return blockList.check(ip, "ipv6");
  } catch {
    return true;
  }
}

const defaultLookup: LookupFn = (host) => dns.lookup(host, { all: true, verbatim: true });

/**
 * Resolves `host` and returns its addresses only if every one is allowed
 * (a mix of public and private answers is refused, not "first wins").
 * IP-literal hosts (with or without [ ]) skip DNS.
 */
export async function resolvePublicAddresses(
  host: string,
  lookup: LookupFn = defaultLookup,
  allow: (ip: string) => boolean = (ip) => !isBlockedAddress(ip),
): Promise<string[]> {
  const name = host.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  let addresses: string[] = [];
  if (net.isIP(name)) {
    addresses = [name];
  } else {
    try {
      addresses = (await lookup(name)).map((a) => a.address);
    } catch {
      // treated as unresolvable below
    }
  }
  if (addresses.length === 0) throw new WebCaptureError("unresolvable_host", `Could not resolve ${name}.`);
  if (!addresses.every((ip) => allow(ip)))
    throw new WebCaptureError("blocked_address", `${name} resolves to an address that is not allowed.`);
  return addresses;
}

/** Validates a user-submitted capture URL; returns the parsed URL. */
export async function assertCapturableUrl(raw: string, lookup?: LookupFn): Promise<URL> {
  if (typeof raw !== "string") throw new WebCaptureError("invalid_url", "The page address is not a valid URL.");
  if (raw.length > MAX_URL_LENGTH) throw new WebCaptureError("url_too_long", "The page address is too long.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebCaptureError("invalid_url", "The page address is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new WebCaptureError("unsupported_scheme", "Only http and https addresses can be captured.");
  if (url.username || url.password)
    throw new WebCaptureError("credentials_not_allowed", "Addresses with a user name or password are not allowed.");
  if (!["", "80", "443"].includes(url.port))
    throw new WebCaptureError("port_not_allowed", "Only ports 80 and 443 are allowed.");
  if (url.href.length > MAX_URL_LENGTH) throw new WebCaptureError("url_too_long", "The page address is too long.");
  await resolvePublicAddresses(url.hostname, lookup);
  return url;
}

const HOP_BY_HOP = ["connection", "proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "upgrade"];

function endToEndHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const drop = new Set(HOP_BY_HOP);
  for (const h of String(headers.connection ?? "").split(",")) drop.add(h.trim().toLowerCase());
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !drop.has(k)) out[k] = v;
  return out;
}

/**
 * Starts the egress proxy on 127.0.0.1:<random>. Plain HTTP must arrive in
 * absolute form (`GET http://host/path`); HTTPS arrives as `CONNECT host:443`.
 * `allow` is a test-only override of the address check.
 */
export async function startEgressProxy(
  opts: { lookup?: LookupFn; allow?: (ip: string) => boolean } = {},
): Promise<EgressProxy> {
  const refused: string[] = [];
  const unreachable: string[] = [];
  const record = (log: string[], entry: string) => {
    if (log.length < MAX_REFUSED) log.push(entry.slice(0, MAX_REFUSED_LENGTH));
  };
  const recordRefusal = (entry: string) => record(refused, entry);
  const sockets = new Set<Duplex>();
  const track = (s: Duplex) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  };

  /** First checked address, or null (and recorded) when refused. */
  const checkedAddress = async (host: string, port: number): Promise<string | null> => {
    try {
      return (await resolvePublicAddresses(host, opts.lookup, opts.allow))[0];
    } catch {
      recordRefusal(`${host}:${port}`);
      return null;
    }
  };

  const server = http.createServer();
  server.setTimeout(IDLE_TIMEOUT_MS);
  server.on("connection", track);

  const reply = (res: http.ServerResponse, status: number): void => {
    res.writeHead(status, { "content-type": "text/plain", connection: "close" });
    res.end(http.STATUS_CODES[status]);
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    req.on("error", () => res.destroy());
    res.on("error", () => {});
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return reply(res, 400); // origin-form or garbage: this is a proxy only
    }
    if (url.protocol !== "http:") return reply(res, 400);
    const port = Number(url.port || 80);
    const ip = await checkedAddress(url.hostname, port);
    if (!ip) return reply(res, 403);
    if (res.destroyed) return;

    const upstream = http.request({
      host: ip, // the checked address; the socket never re-resolves the name
      port,
      method: req.method,
      path: url.pathname + url.search,
      headers: { ...endToEndHeaders(req.headers), host: url.host },
      agent: false,
      timeout: IDLE_TIMEOUT_MS,
    });
    upstream.on("socket", track);
    upstream.on("timeout", () => upstream.destroy());
    // No 502 page: Chrome would show (and the saver save) it as the site.
    // A dropped connection makes Chrome show its own error page instead.
    upstream.on("error", () => {
      if (!res.headersSent) record(unreachable, `${url.hostname}:${port}`);
      res.destroy();
    });
    upstream.on("response", (upRes) => {
      upRes.on("error", () => res.destroy());
      try {
        res.writeHead(upRes.statusCode ?? 502, endToEndHeaders(upRes.headers));
      } catch {
        upRes.destroy();
        return reply(res, 502);
      }
      upRes.pipe(res);
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };

  const handleConnect = async (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => client.destroy());
    if (client instanceof net.Socket) client.setTimeout(IDLE_TIMEOUT_MS, () => client.destroy());
    const refuse = (): void => {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };

    let target: URL | null = null;
    try {
      target = new URL(`http://${req.url ?? ""}`);
    } catch {
      // handled below
    }
    if (!target || target.pathname !== "/" || target.search || target.hash || target.username || target.password) {
      recordRefusal(String(req.url));
      return refuse();
    }
    const port = Number(target.port || 80);
    if (port !== 80 && port !== 443) {
      recordRefusal(`${target.hostname}:${port}`);
      return refuse();
    }
    const ip = await checkedAddress(target.hostname, port);
    if (!ip) return refuse();
    if (client.destroyed) return;

    const where = `${target.hostname}:${port}`;
    const upstream = net.connect({ host: ip, port });
    track(upstream);
    upstream.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy());
    const kill = () => {
      client.destroy();
      upstream.destroy();
    };
    let connected = false;
    upstream.on("error", () => {
      if (!connected) record(unreachable, where);
      kill();
    });
    upstream.on("close", kill);
    client.on("error", kill);
    client.on("close", kill);
    upstream.on("connect", () => {
      connected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  };

  // One bad connection must never take the process down.
  server.on("request", (req, res) => void handleRequest(req, res).catch(() => res.destroy()));
  server.on("connect", (req, client, head) => void handleConnect(req, client, head).catch(() => client.destroy()));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => {});

  return {
    port: (server.address() as net.AddressInfo).port,
    refused,
    unreachable,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
