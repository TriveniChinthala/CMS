import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import sharp from "sharp";
import {
  UPLOAD_TMP_DIR, analysisBytes, detectFileExt, fingerprintUploadedFile, uploadToTempWithTenantLimit, writeUploadedFile,
} from "../src/services/uploadedFile.js";
import { computeFingerprint } from "../src/services/duplicate-detector.js";
import { localDiskDriver } from "../src/services/storageConfig.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";

// CMS-250: uploads go to a temp file on disk instead of into memory, so a 500 MB
// file costs disk, not heap. Everything downstream accepts that file or bytes.

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cms250-")); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function tmpFile(name: string, bytes: Buffer): string {
  const p = path.join(dir, `${crypto.randomUUID()}-${name}`);
  fs.writeFileSync(p, bytes);
  return p;
}

describe("uploaded files on disk", () => {
  it("detects the real file type from a file on disk exactly as from bytes", async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#0b2545" } }).png().toBuffer();
    const p = tmpFile("x.png", png);
    assert.equal(await detectFileExt({ originalname: "x.png", size: png.length, path: p }), "png");
    assert.equal(await detectFileExt({ originalname: "x.png", size: png.length, buffer: png }), "png");
  });

  it("streams a file on disk into storage", async () => {
    const bytes = crypto.randomBytes(256 * 1024);
    const rel = `cms250-test/${crypto.randomUUID()}.bin`;
    try {
      await writeUploadedFile(localDiskDriver, rel, { originalname: "a.bin", size: bytes.length, path: tmpFile("a.bin", bytes) });
      assert.ok(fs.readFileSync(path.join(UPLOADS_ROOT, rel)).equals(bytes));
    } finally {
      fs.rmSync(path.join(UPLOADS_ROOT, "cms250-test"), { recursive: true, force: true });
    }
  });

  it("hashes a large non-image without loading it, matching the in-memory hash", async () => {
    const bytes = crypto.randomBytes(3 * 1024 * 1024);
    const p = tmpFile("clip.mp4", bytes);
    assert.equal((await analysisBytes({ originalname: "clip.mp4", size: bytes.length, path: p })).length, 0,
      "video is probed from disk, never read into memory");
    const fp = await fingerprintUploadedFile({ originalname: "clip.mp4", size: bytes.length, path: p }, "video/mp4");
    assert.equal(fp.contentHash, crypto.createHash("sha256").update(bytes).digest("hex"));
    assert.equal(fp.perceptualHash, null);
  });

  it("still gives images and PDFs their bytes, so image analysis is unchanged", async () => {
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#ffc107" } }).png().toBuffer();
    const p = tmpFile("pic.png", png);
    assert.ok((await analysisBytes({ originalname: "pic.png", size: png.length, path: p })).equals(png));
    const fromDisk = await fingerprintUploadedFile({ originalname: "pic.png", size: png.length, path: p }, "image/png");
    assert.deepEqual(fromDisk, await computeFingerprint(png, "pic.png", "image/png"));
  });
});

describe("upload middleware — tenant limit, to disk", () => {
  let server: http.Server;
  let base: string;
  let seen: { path?: string; buffer?: unknown; existedDuringRequest?: boolean } = {};

  before(async () => {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      // A tenant whose limit is 1 MB.
      req.tenantDb = { get: async () => ({ max_upload_mb: 1 }) } as unknown as Request["tenantDb"];
      next();
    });
    app.post("/upload", uploadToTempWithTenantLimit, (req: Request, res: Response) => {
      const f = (req as Request & { file?: Express.Multer.File }).file!;
      seen = { path: f.path, buffer: f.buffer, existedDuringRequest: fs.existsSync(f.path) };
      res.json({ ok: true });
    });
    app.use((err: { code?: string }, _req: Request, res: Response, _next: NextFunction) => {
      res.status(413).json({ code: err.code });
    });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  async function post(bytes: number): Promise<globalThis.Response> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)]), "f.bin");
    return fetch(`${base}/upload`, { method: "POST", body: form });
  }

  it("writes the upload to a temp file, not memory, and deletes it once the response is sent", async () => {
    const res = await post(200 * 1024);
    assert.equal(res.status, 200);
    assert.ok(seen.path?.startsWith(UPLOAD_TMP_DIR));
    assert.equal(seen.buffer, undefined, "no in-memory copy");
    assert.equal(seen.existedDuringRequest, true);
    for (let i = 0; i < 50 && fs.existsSync(seen.path!); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(seen.path!), false, "temp file removed after the response");
  });

  it("rejects a file over the tenant's limit and leaves nothing behind", async () => {
    const before = fs.existsSync(UPLOAD_TMP_DIR) ? fs.readdirSync(UPLOAD_TMP_DIR).length : 0;
    const res = await post(1024 * 1024 + 1);
    assert.equal(res.status, 413);
    assert.equal((await res.json()).code, "LIMIT_FILE_SIZE");
    for (let i = 0; i < 50 && fs.readdirSync(UPLOAD_TMP_DIR).length > before; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readdirSync(UPLOAD_TMP_DIR).length, before);
  });
});
