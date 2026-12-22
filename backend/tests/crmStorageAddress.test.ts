import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeStorageAddresses, findStorageAddresses } from "../src/services/crmStorageAddress.js";

describe("storage addresses in an Approved Email", () => {
  it("finds object-storage and CDN addresses, in the text and in HTML attributes", () => {
    const found = findStorageAddresses(
      'See https://allegopharma-cms.s3.ap-south-2.amazonaws.com/docs/page-0001.pdf and <a href="https://d111.cloudfront.net/x.pdf">file</a>. ' +
      "Also https://storage.googleapis.com/bucket/a.pdf, https://acct.blob.core.windows.net/c/a.pdf and https://bucket.s3.amazonaws.com/a.pdf.",
    );
    assert.deepEqual(found, [
      "https://allegopharma-cms.s3.ap-south-2.amazonaws.com/docs/page-0001.pdf",
      "https://d111.cloudfront.net/x.pdf",
      "https://storage.googleapis.com/bucket/a.pdf",
      "https://acct.blob.core.windows.net/c/a.pdf",
      "https://bucket.s3.amazonaws.com/a.pdf",
    ]);
  });

  it("finds a signed link on a custom domain by its signature", () => {
    assert.deepEqual(
      findStorageAddresses("https://files.example.com/a.pdf?X-Amz-Signature=abc&X-Amz-Expires=300"),
      ["https://files.example.com/a.pdf?X-Amz-Signature=abc&X-Amz-Expires=300"],
    );
  });

  it("does not report the CMS preview link, the CMS itself, or an ordinary website", () => {
    assert.deepEqual(
      findStorageAddresses(
        "Acaroid: https://cmsdev.sciagen.ai/v/VgU5cC7nnILwK7k1Rqt-LdUDxeIHV_PlM3r_GW-TB2s\n" +
        "https://cmsdev.sciagen.ai/api/public-brand/logo-acaroid.png and www.allergopharma.com and https://www.allergopharma.com/privacy",
      ),
      [],
    );
  });

  it("does not report a brand picture under a brand/ folder, but does report a document in the same bucket", () => {
    const bucket = "https://allegopharma-cms.s3.ap-south-2.amazonaws.com";
    assert.deepEqual(findStorageAddresses(`<img src="${bucket}/beta-docs/brand/logo-acaroid.3f9c1a2b.png">`), []);
    assert.deepEqual(findStorageAddresses(`<img src="${bucket}/beta-docs/brand/header.JPG">`), []);
    // A document, a non-image under brand/, and an image outside brand/ are reported.
    assert.deepEqual(
      findStorageAddresses(`${bucket}/beta-docs/docs/page-0001.pdf ${bucket}/beta-docs/brand/notes.pdf ${bucket}/beta-docs/other/logo.png`),
      [`${bucket}/beta-docs/docs/page-0001.pdf`, `${bucket}/beta-docs/brand/notes.pdf`, `${bucket}/beta-docs/other/logo.png`],
    );
  });

  it("reports each address once, ignores trailing punctuation, and copes with empty input", () => {
    const u = "https://b.s3.amazonaws.com/a.pdf";
    assert.deepEqual(findStorageAddresses(`${u}, again ${u}.`), [u]);
    assert.deepEqual(findStorageAddresses(""), []);
    assert.deepEqual(findStorageAddresses(null), []);
    assert.deepEqual(findStorageAddresses(undefined), []);
  });

  it("describes the addresses briefly", () => {
    assert.equal(describeStorageAddresses(["https://b.s3.amazonaws.com/docs/a.pdf"]), "b.s3.amazonaws.com/docs/a.pdf");
    const many = ["https://a.s3.amazonaws.com/1", "https://b.s3.amazonaws.com/2", "https://c.s3.amazonaws.com/3", "https://d.s3.amazonaws.com/4"];
    assert.match(describeStorageAddresses(many), /and 1 more$/);
  });
});
