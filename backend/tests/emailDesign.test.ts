/**
 * The visual email builder's server side (migration 168): design parsing and validation, the compiler,
 * compliance locks, and the layout version lifecycle (draft -> publish freezes -> next edit opens a new draft).
 */
import "./helpers/loadTestEnv.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { makeDb, withRollback, TEST_URL } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  parseDesign, starterDesign, starterDesignFor, validateDesign, validateAgainstBase, allBlocks, STARTER_KEYS,
  type EmailDesign,
} from "../src/services/emailDesign/design.js";
import { compileDesign, COMPILER_VERSION } from "../src/services/emailDesign/compile.js";
import { EMAIL_FONTS, emailFontFor } from "../src/services/emailDesign/fonts.js";
import {
  createEmailLayout, getEmailLayout, listEmailLayouts, publishEmailLayout, saveEmailLayoutDesign,
  duplicateEmailLayout, EmailLayoutError,
} from "../src/services/emailDesign/layouts.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
after(async () => { await pool.end().catch(() => undefined); });

const keyOf = (issues: Array<{ key: string }>, key: string) => issues.find((i) => i.key === key);

describe("email design model", () => {
  it("the starter design is valid and complete", () => {
    const d = starterDesign();
    const issues = validateDesign(d);
    assert.deepEqual(issues.filter((i) => i.level === "block"), [], "no blockers");
    const types = allBlocks(d).map((b) => b.type);
    for (const t of ["logo", "hero", "headline", "text", "attachments", "mandatory", "footer"]) {
      assert.ok(types.includes(t as never), `starter has a ${t} block`);
    }
  });

  it("every starter is usable: the designed ones publish-clean, the blank one is free but guarded", () => {
    for (const key of STARTER_KEYS) {
      const d = starterDesignFor(key);
      // Round-trips through the parser untouched: what we seed is what the model accepts.
      assert.deepEqual(parseDesign(JSON.stringify(d)), d, `${key} round-trips`);
      const blockers = validateDesign(d).filter((i) => i.level === "block");
      if (key === "blank") {
        // Mandatory information and Footer are optional blocks: a blank canvas demands nothing.
        assert.deepEqual(blockers, [], "a blank canvas has nothing missing");
        assert.equal(d.rows.length, 0);
      } else {
        assert.deepEqual(blockers, [], `${key} starts publish-clean`);
      }
    }
    const newsletter = starterDesignFor("newsletter");
    assert.ok(newsletter.rows.some((r) => r.columns.length === 2), "the newsletter shows off a two-column section");
    assert.ok(allBlocks(starterDesignFor("followup")).some((b) => b.type === "attachments"), "the follow-up carries the documents");
  });

  it("parsing drops what the model does not know and refuses what cannot be a design", () => {
    const d = parseDesign(JSON.stringify({
      schemaVersion: 1,
      settings: { primary: "#112233", onPrimary: "javascript:alert(1)", font: "comic sans" },
      rows: [{ id: "r1", columns: [{ width: 100, blocks: [
        { id: "b1", type: "text", html: "<p>hi</p>", evil: "x" },
        { id: "b2", type: "marquee" },
      ] }] }],
    }));
    assert.equal(d.settings.primary, "#112233");
    assert.equal(d.settings.onPrimary, "#ffffff", "a non-colour falls back");
    assert.equal(d.settings.font, "gothic");
    assert.equal(allBlocks(d).length, 1, "the unknown block type is dropped");
    assert.throws(() => parseDesign('{"schemaVersion": 99, "rows": []}'), /schemaVersion/);
    assert.throws(() => parseDesign("[1,2]"), /object/);
  });

  it("validation blocks the compliance gaps and unsafe values", () => {
    const d = starterDesign();
    // Empty the mandatory block, break a link, point an image outside the CMS.
    for (const b of allBlocks(d)) {
      if (b.type === "mandatory") b.html = "<p> </p>";
      if (b.type === "text") b.html = '<p>see https://allegopharma-cms.s3.eu-central-1.amazonaws.com/x.pdf</p>';
    }
    d.rows[0].columns[0].blocks.push({ id: "btn1", type: "button", text: "Go", href: "http://plain.example" });
    d.rows[0].columns[0].blocks.push({ id: "img1", type: "image", src: "https://evil.example/x.png", alt: "x" });
    const issues = validateDesign(d);
    assert.ok(keyOf(issues, "mandatory_empty"), "empty mandatory text is pointed out");
    assert.ok(keyOf(issues, "bad_link"), "http link refused");
    assert.ok(keyOf(issues, "image_not_cms"), "outside image refused");
    assert.ok(keyOf(issues, "storage_address"), "an S3 address in the text is refused");
    assert.equal(keyOf(issues, "mandatory_empty")!.level, "warn", "an optional block that is there but empty only warns");

    // Mandatory information and Footer are optional: an email without them has nothing missing.
    const gone = starterDesign();
    gone.rows = gone.rows.filter((r) => r.columns.every((c) => c.blocks.every((b) => b.type !== "footer" && b.type !== "mandatory")));
    assert.deepEqual(validateDesign(gone).filter((i) => i.level === "block"), []);
    // ...and an older layout's "required" flag on them no longer binds.
    const old = parseDesign({ schemaVersion: 1, settings: {}, rows: [{ id: "r", columns: [{ width: 100, blocks: [{ id: "m", type: "mandatory", required: true, html: "<p>x</p>" }] }] }] });
    assert.equal(allBlocks(old)[0].required, undefined);
  });

  it("compiles deterministic, email-safe HTML and matching plain text", () => {
    const d = starterDesign();
    const one = compileDesign(d, { assetBaseUrl: "https://cms.example.com" });
    const two = compileDesign(d, { assetBaseUrl: "https://cms.example.com" });
    assert.equal(one.html, two.html, "same design, same bytes");
    assert.ok(one.html.startsWith("<!DOCTYPE html>"));
    assert.match(one.html, /width="600"/);
    assert.match(one.html, /@media only screen and \(max-width:620px\)/, "phone styles");
    assert.match(one.html, /<div>\{\{attachments\}\}<\/div>/, "the token survives in its own div for the CRM pipeline");
    assert.match(one.html, /data-cms-block="mandatory"/);
    assert.doesNotMatch(one.html, /<script/i);
    assert.ok(one.text.includes("{{attachments}}"), "the plain part places the documents too");
    assert.ok(one.text.includes("Company name"), "footer lines in the text part");
    assert.equal(one.issues.length, 0, "a starter email is nowhere near the Gmail limit");
    // Sample mode draws buttons instead of the token, for the designer's eyes only.
    assert.doesNotMatch(compileDesign(d, { sampleDocuments: true }).html, /\{\{attachments\}\}/);
  });

  it("script and event markup in a text block never reaches the email", () => {
    const d = starterDesign();
    for (const b of allBlocks(d)) {
      if (b.type === "text") b.html = `<p onclick="x()">a</p><script>alert(1)</script><img src="https://evil/x.png"><a href="javascript:alert(1)">b</a>`;
    }
    const { html } = compileDesign(d);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /onclick/i);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /evil\/x\.png/, "an outside image in rich text is stripped");
  });

  it("everything the text toolbar writes survives the sanitiser", () => {
    const d = starterDesign();
    const primary = d.settings.primary;
    for (const b of allBlocks(d)) {
      if (b.type === "text") {
        b.html =
          `<p><strong>b</strong> <em>i</em> <u>u</u> ` +
          `<span style="color:${primary}">brand</span> <span style="font-size:18px">big</span> ` +
          `<a href="https://example.com">link</a> <a href="mailto:x@y.z">mail</a></p>` +
          `<ul><li>one</li><li>two</li></ul><ol><li>1</li></ol>`;
      }
    }
    const { html } = compileDesign(d);
    for (const kept of ["<strong>b</strong>", "<em>i</em>", "<u>u</u>", `color:${primary}`, "font-size:18px",
      'href="https://example.com"', 'href="mailto:x@y.z"', "<li", "</ul>", "</ol>"]) {
      assert.ok(html.includes(kept), `kept: ${kept}`);
    }
  });

  it("locks hold against a tampered draft", () => {
    const base = starterDesign();
    const draft: EmailDesign = JSON.parse(JSON.stringify(base));
    assert.deepEqual(validateAgainstBase(base, draft), [], "an untouched draft is legal");

    // Removing a remove-locked block, editing locked content, changing settings.
    const logo = allBlocks(base).find((b) => b.type === "logo")!;
    logo.lock = { content: true, remove: true };
    const d2: EmailDesign = JSON.parse(JSON.stringify(base));
    for (const b of allBlocks(d2)) if (b.type === "logo") b.alt = "tampered";
    assert.ok(validateAgainstBase(base, d2).some((i) => i.key === "locked_content"));

    const d3: EmailDesign = JSON.parse(JSON.stringify(base));
    d3.rows = d3.rows.filter((r) => r.columns.every((c) => c.blocks.every((b) => b.type !== "logo")));
    assert.ok(validateAgainstBase(base, d3).some((i) => i.key === "locked_removed"));

    const d4: EmailDesign = JSON.parse(JSON.stringify(base));
    d4.settings.primary = "#ff0000";
    d4.settings.font = "georgia";
    // The colours and font are the draft's to change (a returned template is corrected in full); block locks stay.
    assert.deepEqual(validateAgainstBase(base, d4), []);
  });
});

describe("email layout lifecycle", () => {
  async function seedTenant(client: pg.PoolClient): Promise<{ tenantId: number; userId: number }> {
    const slug = `el-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    const t = await client.query<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [slug]);
    const u = await client.query<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1, $2, 'x', 'L', 'active') RETURNING id",
      [t.rows[0].id, `${slug}@test.local`],
    );
    return { tenantId: t.rows[0].id, userId: u.rows[0].id };
  }

  it("create, autosave with a revision guard, publish freezes, the next edit opens a new draft", async () => {
    await withRollback(pool, async (client) => {
      const { tenantId, userId } = await seedTenant(client);
      const tdb = getTenantDb(makeDb(client), tenantId);

      const made = await createEmailLayout(tdb, { name: "Acaroid product email", createdBy: userId });
      assert.equal(made.version.version, 1);
      assert.equal(made.version.status, "draft");
      assert.equal(made.version.revision, 0);

      // Autosave with the loaded revision works; a stale one is refused.
      const design = made.design;
      for (const b of allBlocks(design)) if (b.type === "headline") b.text = "Dear {{HCP Name}}, hello";
      const saved = await saveEmailLayoutDesign(tdb, { layoutId: made.layout.id, design, revision: 0, actorId: userId });
      assert.equal(saved.detail.version.revision, 1);
      await assert.rejects(
        saveEmailLayoutDesign(tdb, { layoutId: made.layout.id, design, revision: 0, actorId: userId }),
        (e: EmailLayoutError) => e.code === "stale_revision",
      );

      // Publishing works without any MLR approval document number; when one IS supplied, it must be approved and current.
      await assert.rejects(
        publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId, approvalDocumentNumber: "NO_SUCH_DOC" }),
        (e: EmailLayoutError) => e.code === "approval_document_required",
      );
      // Publish compiles and freezes without requiring a document number.
      const published = await publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId });
      assert.equal(published.version.approval_document_id ?? null, null, "no MLR document number required");
      assert.equal(published.version.status, "published");
      assert.equal(published.layout.status, "published");
      assert.equal(published.layout.current_version_id, published.version.id);
      assert.equal(published.version.compiler_version, COMPILER_VERSION);
      assert.ok(published.version.compiled_html!.includes("Dear {{HCP Name}}, hello"));
      assert.match(published.version.content_hash ?? "", /^[0-9a-f]{64}$/);

      // Editing after publish opens version 2 as a draft; version 1 is untouched.
      const again = await saveEmailLayoutDesign(tdb, { layoutId: made.layout.id, design, revision: 0, actorId: userId });
      assert.equal(again.detail.version.version, 2);
      assert.equal(again.detail.version.status, "draft");
      const v1 = await tdb.get<{ status: string; compiled_html: string }>(
        "SELECT status, compiled_html FROM email_layout_versions WHERE layout_id = ? AND version = 1", [made.layout.id],
      );
      assert.equal(v1!.status, "published");

      // Publishing AGAIN must say what changed; the note stays with the version.
      await assert.rejects(
        publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId }),
        (e: EmailLayoutError) => e.code === "change_note_required",
      );
      await seedLinkedDocument(tdb, "LAY_MLR-0001", userId);
      const v2 = await publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId, note: "New greeting line.", approvalDocumentNumber: "LAY_MLR-0001" });
      assert.equal(v2.version.version, 2);
      assert.equal(v2.version.change_note, "New greeting line.");
      assert.ok(v2.version.approval_document_id, "optional MLR document number is linked when provided");
      await saveEmailLayoutDesign(tdb, { layoutId: made.layout.id, design, revision: 0, actorId: userId });

      const listed = await listEmailLayouts(tdb);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].draft_open, true);
      assert.equal(listed[0].latest_version, 3);

      const copy = await duplicateEmailLayout(tdb, { layoutId: made.layout.id, name: "Copy of Acaroid", actorId: userId });
      assert.equal(copy.version.version, 1);

      // Starters: blank really starts empty; an unknown key falls back to the branded skeleton.
      const blank = await createEmailLayout(tdb, { name: "From scratch", createdBy: userId, starter: "blank" });
      assert.equal(blank.design.rows.length, 0);
      const fallback = await createEmailLayout(tdb, { name: "Odd starter", createdBy: userId, starter: "nope" });
      assert.ok(allBlocks(fallback.design).some((b) => b.type === "hero"), "unknown starter gives the branded skeleton");
      await assert.rejects(
        createEmailLayout(tdb, { name: "Acaroid product email", createdBy: userId }),
        (e: EmailLayoutError) => e.code === "name_taken",
      );
    });
  });

  it("a design with blockers cannot be published", async () => {
    await withRollback(pool, async (client) => {
      const { tenantId, userId } = await seedTenant(client);
      const tdb = getTenantDb(makeDb(client), tenantId);
      const made = await createEmailLayout(tdb, { name: "Broken", createdBy: userId });
      const design = made.design;
      design.rows[0].columns[0].blocks.push({ id: "bad-img", type: "image", src: "https://evil.example/x.png", alt: "x" });
      await saveEmailLayoutDesign(tdb, { layoutId: made.layout.id, design, revision: 0, actorId: userId });
      await seedLinkedDocument(tdb, "LAY_MLR-0002", userId);
      await assert.rejects(
        publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId, approvalDocumentNumber: "LAY_MLR-0002" }),
        (e: EmailLayoutError) => e.code === "design_has_blockers" && (e.issues ?? []).some((i) => i.key === "image_not_cms"),
      );
      const row = await getEmailLayout(tdb, made.layout.id);
      assert.equal(row.version.status, "draft", "nothing was frozen");
    });
  });
});

describe("Email fonts", () => {
  it("a design may use any of the email-safe fonts; an unknown one falls back to Century Gothic", () => {
    for (const font of Object.keys(EMAIL_FONTS)) {
      const d = parseDesign({ ...starterDesign(), settings: { ...starterDesign().settings, font } });
      assert.equal(d.settings.font, font);
      const html = compileDesign(d).html;
      assert.ok(html.includes(`font-family:${EMAIL_FONTS[font as keyof typeof EMAIL_FONTS].stack}`), `${font} reaches the compiled email`);
      assert.doesNotMatch(EMAIL_FONTS[font as keyof typeof EMAIL_FONTS].stack, /"/, "single quotes only (style attribute)");
    }
    assert.equal(parseDesign({ ...starterDesign(), settings: { ...starterDesign().settings, font: "comic" } }).settings.font, "gothic");
  });

  it("a pasted email's font family maps to the closest email font", () => {
    assert.equal(emailFontFor("'Segoe UI', Roboto, sans-serif"), "segoe");
    assert.equal(emailFontFor("Verdana, Geneva"), "verdana");
    assert.equal(emailFontFor("\"Times New Roman\", serif"), "times");
    assert.equal(emailFontFor("Brand Sans, sans-serif"), "arial", "an unknown brand font falls to its generic family");
    assert.equal(emailFontFor("Brand Display"), undefined);
  });
});
