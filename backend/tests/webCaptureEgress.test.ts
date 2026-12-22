import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import {
  isBlockedAddress,
  assertCapturableUrl,
  startEgressProxy,
  type EgressProxy,
} from "../src/services/webCapture/egress.js";

// Local helpers. Nothing here touches the real internet: hostnames are
// resolved by an injected lookup and every server listens on loopback.
async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

function getViaProxy(proxyPort: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: proxyPort, path: target, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function rawConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("close", () => resolve(data));
    sock.on("error", reject);
  });
}

describe("web capture egress guard", () => {
  const cleanup: Array<() => Promise<void>> = [];
  after(async () => {
    for (const fn of cleanup) await fn();
  });

  it("blocks every listed range and allows public addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254",
                      "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"])
      assert.equal(isBlockedAddress(ip), true, ip);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isBlockedAddress(ip), false, ip);
  });

  it("treats hex-form IPv4-mapped addresses and garbage as blocked", () => {
    for (const ip of ["::ffff:7f00:1", "0:0:0:0:0:ffff:a9fe:a9fe", "::", "not-an-ip", ""])
      assert.equal(isBlockedAddress(ip), true, ip);
    assert.equal(isBlockedAddress("::ffff:808:808"), false);
  });

  it("blocks IPv6 ranges that embed or translate to IPv4", () => {
    for (const ip of ["::127.0.0.1", "::7f00:1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a9fe:a9fe",
                      "2002:7f00:1::", "fec0::1"])
      assert.equal(isBlockedAddress(ip), true, ip);
    assert.equal(isBlockedAddress("2606:4700:4700::1111"), false);
  });

  it("refuses encoded loopback forms", async () => {
    for (const u of ["http://2130706433/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://localhost./", "http://127.1/"])
      await assert.rejects(assertCapturableUrl(u), { code: "blocked_address" }, u);
  });

  it("refuses a host with any private address", async () => {
    const lookup = async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }];
    await assert.rejects(assertCapturableUrl("https://mixed.example/", lookup), { code: "blocked_address" });
  });

  it("rejects bad URLs with their own codes", async () => {
    const pub = async () => [{ address: "8.8.8.8", family: 4 }];
    await assert.rejects(assertCapturableUrl("ftp://x.example/", pub), { code: "unsupported_scheme" });
    await assert.rejects(assertCapturableUrl("https://u:p@x.example/", pub), { code: "credentials_not_allowed" });
    await assert.rejects(assertCapturableUrl("https://x.example:8443/", pub), { code: "port_not_allowed" });
    await assert.rejects(assertCapturableUrl("not a url", pub), { code: "invalid_url" });
    await assert.rejects(assertCapturableUrl("https://x.example/" + "a".repeat(2050), pub), { code: "url_too_long" });
    await assert.rejects(assertCapturableUrl("https://nowhere.example/", async () => []), { code: "unresolvable_host" });
    await assert.rejects(
      assertCapturableUrl("https://nowhere.example/", async () => { throw new Error("ENOTFOUND"); }),
      { code: "unresolvable_host" },
    );
    assert.equal((await assertCapturableUrl("https://x.example/p?q=1", pub)).href, "https://x.example/p?q=1");
  });

  it("proxy refuses a redirect into a blocked address", async () => {
    const internal = http.createServer((_req, res) => res.end("SECRET"));
    const internalPort = await listen(internal);
    cleanup.push(() => new Promise((r) => internal.close(() => r())));

    // The lookup must never be consulted for IP-literal targets.
    const proxy: EgressProxy = await startEgressProxy({
      lookup: async () => { throw new Error("lookup must not be called"); },
    });
    cleanup.push(() => proxy.close());

    const res = await getViaProxy(proxy.port, `http://127.0.0.1:${internalPort}/`);
    assert.equal(res.status, 403);
    assert.ok(!res.body.includes("SECRET"));
    assert.ok(proxy.refused.includes(`127.0.0.1:${internalPort}`), proxy.refused.join(","));

    const reply = await rawConnect(proxy.port, "169.254.169.254:443");
    assert.match(reply, /^HTTP\/1\.1 403/);
    assert.ok(proxy.refused.includes("169.254.169.254:443"));

    // CONNECT is only for 80/443, even to a public address.
    const pubProxy = await startEgressProxy({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    cleanup.push(() => pubProxy.close());
    assert.match(await rawConnect(pubProxy.port, "public.test:8443"), /^HTTP\/1\.1 403/);
    assert.ok(pubProxy.refused.includes("public.test:8443"));
  });

  it("caps the refused log at 50 entries of at most 200 chars", async () => {
    const proxy = await startEgressProxy({ lookup: async () => { throw new Error("no dns in tests"); } });
    cleanup.push(() => proxy.close());
    await rawConnect(proxy.port, "x".repeat(300) + ":443/path");
    for (let i = 0; i < 55; i++) await rawConnect(proxy.port, "169.254.169.254:443");
    assert.equal(proxy.refused.length, 50);
    assert.equal(proxy.refused[0].length, 200);
  });

  it("records a dead host as unreachable and drops the connection instead of serving a 502 page", async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r)); // nothing listens on this port now
    const proxy = await startEgressProxy({ allow: (ip) => ip === "127.0.0.1" });
    cleanup.push(() => proxy.close());
    // A dropped connection makes Chrome show its own error page, not a page it would save.
    await assert.rejects(getViaProxy(proxy.port, `http://127.0.0.1:${port}/`));
    assert.deepEqual(proxy.unreachable, [`127.0.0.1:${port}`]);
    assert.deepEqual(proxy.refused, []);
  });

  it("proxy forwards a request to an allowed host", async () => {
    let seenHost = "";
    let seenProxyHeader: string | undefined;
    const site = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      seenProxyHeader = req.headers["proxy-authorization"] as string | undefined;
      res.end(req.url === "/hello?x=1" ? "hello" : "wrong path " + req.url);
    });
    const port = await listen(site);
    cleanup.push(() => new Promise((r) => site.close(() => r())));

    const lookups: string[] = [];
    const proxy = await startEgressProxy({
      lookup: async (host) => { lookups.push(host); return [{ address: "127.0.0.1", family: 4 }]; },
      allow: (ip) => ip === "127.0.0.1",
    });
    cleanup.push(() => proxy.close());

    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1", port: proxy.port, path: `http://allowed.test:${port}/hello?x=1`, agent: false,
          headers: { "Proxy-Authorization": "Basic c2VjcmV0", "Proxy-Connection": "keep-alive" },
        },
        (r) => {
          let body = "";
          r.setEncoding("utf8");
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(res.status, 200);
    assert.equal(res.body, "hello");
    assert.equal(seenHost, `allowed.test:${port}`);
    assert.equal(seenProxyHeader, undefined);
    assert.deepEqual(lookups, ["allowed.test"]);
    assert.deepEqual(proxy.refused, []);
  });
});
