/**
 * The brand pictures of a branded email live in the tenant's S3 under brand/. Tested against an in-memory bucket:
 * what is copied, what it is called, what happens when S3 fails, and what the self-check can tell about the bucket.
 */
import "./helpers/loadTestEnv.js";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ObjectHeaders, StorageDriver } from "../src/services/storageConfig.js";
import {
  BRAND_PREFIX, brandObjectKey, brandPublicUrls, ensureBrandAssets, probeBrandAssets, readBrandAsset, resetBrandAssetMemory,
} from "../src/services/crmBrandAssets.js";
import { COMPANY_LOGO, getTheme, renderThemedEmail, themeAssetFiles } from "../src/services/crmEmailThemes.js";

class FakeBucket implements StorageDriver {
  readonly provider = "s3" as const;
  objects = new Map<string, { bytes: Buffer; headers?: ObjectHeaders }>();
  writes = 0;
  failWrites = false;
  async write(rel: string, bytes: Buffer, headers?: ObjectHeaders) { if (this.failWrites) throw new Error("AccessDenied"); this.writes++; this.objects.set(rel, { bytes, headers }); }
  async read(rel: string) { return this.objects.get(rel)!.bytes; }
  async delete(rel: string) { this.objects.delete(rel); }
  async exists(rel: string) { return this.objects.has(rel); }
  getPublicObjectUrl(rel: string) { return `https://bucket.s3.eu-central-1.amazonaws.com/tenant-prefix/${rel}`; }
}

const FILES = ["logo-acaroid.png", "hero-acaroid.jpg", "logo-allergopharma.png"];

describe("brand pictures in S3", () => {
  beforeEach(() => resetBrandAssetMemory());

  it("names each file by its content: stable, with 8 hex digits, under brand/", () => {
    const key = brandObjectKey("logo-acaroid.png")!;
    assert.match(key, /^brand\/logo-acaroid\.[0-9a-f]{8}\.png$/);
    assert.equal(brandObjectKey("logo-acaroid.png"), key, "the same bytes, the same name");
    assert.notEqual(brandObjectKey("logo-allergovit.png"), brandObjectKey("logo-acaroid.png"));
    assert.ok(key.startsWith(BRAND_PREFIX));
    assert.equal(brandObjectKey("nope.png"), null);
    assert.equal(readBrandAsset("../../package.json"), null, "only the fixed files, never a path");
  });

  it("copies what is missing with its image type and a long cache, once", async () => {
    const bucket = new FakeBucket();
    const urls = await ensureBrandAssets(bucket, FILES, "t1");
    assert.ok(urls);
    assert.equal(bucket.writes, 3);
    for (const f of FILES) {
      const key = brandObjectKey(f)!;
      assert.equal(urls[f], `https://bucket.s3.eu-central-1.amazonaws.com/tenant-prefix/${key}`);
      assert.equal(bucket.objects.get(key)!.headers?.contentType, f.endsWith(".png") ? "image/png" : "image/jpeg");
      assert.match(bucket.objects.get(key)!.headers?.cacheControl ?? "", /immutable/);
    }
    await ensureBrandAssets(bucket, FILES, "t1");
    assert.equal(bucket.writes, 3, "nothing is copied twice");
  });

  it("does not copy a file that is already in the bucket", async () => {
    const bucket = new FakeBucket();
    bucket.objects.set(brandObjectKey("logo-acaroid.png")!, { bytes: Buffer.from("x") });
    await ensureBrandAssets(bucket, FILES, "t2");
    assert.equal(bucket.writes, 2);
  });

  it("returns null, not an error, when S3 refuses: the email then uses the CMS's own address", async () => {
    const bucket = new FakeBucket();
    bucket.failWrites = true;
    assert.equal(await ensureBrandAssets(bucket, FILES, "t3"), null);
  });

  it("is not for a driver that is not S3, nor for an unknown file", async () => {
    const local = { ...new FakeBucket(), provider: "local" as const } as unknown as StorageDriver;
    assert.equal(await ensureBrandAssets(local, FILES, "t4"), null);
    assert.equal(brandPublicUrls(new FakeBucket(), ["nope.png"]), null);
  });

  it("the email loads the S3 address for the files it has and the CMS address for the rest", () => {
    const theme = getTheme("acaroid")!;
    const html = renderThemedEmail({
      theme, subject: "s", bodyHtml: "<p>x</p>", assetBaseUrl: "https://cms.example.com",
      assetUrls: { "logo-acaroid.png": "https://bucket.example/brand/logo-acaroid.1234abcd.png" },
    });
    assert.ok(html.includes("src='https://bucket.example/brand/logo-acaroid.1234abcd.png'"));
    assert.ok(html.includes("https://cms.example.com/api/public-brand/hero-acaroid.jpg"), "a file with no S3 address falls back");
    // With only S3 addresses and no CMS address the email needs nothing from the CMS.
    const s3only = renderThemedEmail({ theme, subject: "s", bodyHtml: "<p>x</p>", assetUrls: Object.fromEntries(themeAssetFiles(theme).map((f) => [f, `https://b.example/${f}`])) });
    assert.ok(!s3only.includes("/api/public-brand/") && s3only.includes("https://b.example/hero-acaroid.jpg"));
  });

  it("lists the files an email needs: logo, key visual, company logo (not twice on its own theme)", () => {
    assert.deepEqual(themeAssetFiles(getTheme("acaroid")!), ["logo-acaroid.png", "hero-acaroid.jpg", COMPANY_LOGO]);
    assert.deepEqual(themeAssetFiles(getTheme("diagnostics")!), ["logo-diagnostics.png", COMPANY_LOGO]);
    assert.deepEqual(themeAssetFiles(getTheme("allergopharma")!), ["logo-allergopharma.png"]);
    assert.deepEqual(themeAssetFiles(getTheme("novo-helisen")!, "NOVO-HELISEN Depot")[0], "logo-novo-helisen-depot.png");
  });

  it("tells what is at each address: in the bucket or not, readable by anyone or refused", async () => {
    const bucket = new FakeBucket();
    const urls = (await ensureBrandAssets(bucket, FILES, "t5"))!;
    bucket.objects.delete(brandObjectKey("hero-acaroid.jpg")!);
    const status: Record<string, number> = { [urls["logo-acaroid.png"]]: 200, [urls["logo-allergopharma.png"]]: 403 };
    const fake = (async (url: string) => ({ status: status[url] ?? 404 })) as unknown as typeof fetch;
    const probes = await probeBrandAssets(bucket, urls, fake);
    const by = Object.fromEntries(probes.map((p) => [p.file, p]));
    assert.deepEqual([by["logo-acaroid.png"].inBucket, by["logo-acaroid.png"].publicStatus], [true, 200]);
    assert.equal(by["hero-acaroid.jpg"].inBucket, false);
    assert.equal(by["logo-allergopharma.png"].publicStatus, 403);
    const down = await probeBrandAssets(bucket, urls, (async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    assert.equal(down[0].publicStatus, null);
  });
});
