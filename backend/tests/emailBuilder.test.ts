import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { createTextAsset, transitionTextAsset } from "../src/services/textAssets.js";
import { assembleDocument } from "../src/services/modularContent.js";
import {
  DEFAULT_EMAIL_WIDTH,
  escapeHtml,
  renderDocumentEmail,
} from "../src/services/emailBuilder.js";

// ---------------------------------------------------------------------------
// CRM Email Builder — Roadmap #96.
//
// Three claims are worth proving, and only one of them is obvious:
//
//   1. THE ORDER AND THE CONTENT ARE REAL. The rendered HTML contains the
//      module text, in the assembled order. An email builder that renders
//      placeholder structure and loses the copy is worse than no builder.
//   2. THE STYLING IS ACTUALLY INLINE. This is the claim most likely to be
//      asserted and not checked. Gmail strips <style> blocks, so a renderer
//      that quietly grew a stylesheet would produce an email that looks right
//      in every preview and unstyled in the client that matters most. The tests
//      therefore check BOTH that style="…" attributes are present AND that no
//      <style> element or class attribute exists anywhere in the output.
//   3. TENANT ISOLATION.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

async function approvedModule(
  tdb: TenantDb,
  ctx: InnovationFixture,
  name: string,
  content: string,
  opts: { assetType?: string; modulePayload?: unknown } = {},
): Promise<number> {
  const id = await createTextAsset(tdb, {
    name, assetType: opts.assetType ?? "copy_block", content,
    modulePayload: opts.modulePayload,
  }, ctx.users.author);
  await transitionTextAsset(tdb, id, "under_review", ctx.users.author);
  await transitionTextAsset(tdb, id, "approved", ctx.users.medical);
  return id;
}

/** An 'email'-subtype document — the real content_taxonomy row, seeded here
 *  because the fixture only seeds four subtypes. */
async function emailDoc(
  tdb: TenantDb,
  ctx: InnovationFixture,
  title = "Alpha Rep-Triggered Email",
): Promise<number> {
  const emailType = Number((await tdb.run(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
     VALUES ('email', 'Email', 'Material', 7, 1, 1)`,
  )).lastInsertRowid);
  return makeDocument(tdb, ctx, {
    title,
    stageId: ctx.stages.draft,
    createdBy: ctx.users.author,
    brandId: ctx.brands.alpha,
    documentTypeId: emailType,
  });
}

/** Everything between <style ...> tags, and every class="…" attribute. */
function findStylesheets(html: string): string[] {
  return html.match(/<style[\s>]/gi) ?? [];
}
function findClassAttributes(html: string): string[] {
  return html.match(/\sclass\s*=/gi) ?? [];
}

// ---------------------------------------------------------------------------
describe("email builder — the assembled content is really in the output", () => {
  it("renders every module's text, in the assembled order", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const head = await approvedModule(ctx.tdb, ctx, "Headline", "Once-daily Alpha", {
        assetType: "headline",
      });
      const body = await approvedModule(ctx.tdb, ctx, "Body",
        "Alpha achieves high clinical cure rates in adults.");
      const isi = await approvedModule(ctx.tdb, ctx, "ISI",
        "Important safety information applies.", { assetType: "boilerplate" });

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [head, body, isi],
      });

      const { html, blockCount, subject } = await renderDocumentEmail(ctx.tdb, d);

      assert.equal(blockCount, 3);
      // The subject defaults to the document's title — the document IS the
      // email, so there is nowhere else for it to come from.
      assert.equal(subject, "Alpha Rep-Triggered Email");

      for (const text of [
        "Once-daily Alpha",
        "Alpha achieves high clinical cure rates in adults.",
        "Important safety information applies.",
      ]) {
        assert.ok(html.includes(text), `expected the rendered email to contain: ${text}`);
      }

      // ORDER, not merely presence. A renderer that emitted the right blocks in
      // the wrong sequence would pass a contains-check and produce an email
      // with the safety information above the headline.
      const positions = [
        html.indexOf("Once-daily Alpha"),
        html.indexOf("Alpha achieves high clinical cure rates"),
        html.indexOf("Important safety information applies."),
      ];
      assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    });
  });

  it("follows a reorder — the render reads the stored composition, not a cache", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const a = await approvedModule(ctx.tdb, ctx, "A", "FIRST BLOCK");
      const b = await approvedModule(ctx.tdb, ctx, "B", "SECOND BLOCK");

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [a, b] });
      const before = await renderDocumentEmail(ctx.tdb, d);
      assert.ok(before.html.indexOf("FIRST BLOCK") < before.html.indexOf("SECOND BLOCK"));

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [b, a] });
      const after = await renderDocumentEmail(ctx.tdb, d);
      assert.ok(after.html.indexOf("SECOND BLOCK") < after.html.indexOf("FIRST BLOCK"));
    });
  });

  it("renders each module type as the markup that type needs", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const head = await approvedModule(ctx.tdb, ctx, "H", "Big News", { assetType: "headline" });
      const img = await approvedModule(ctx.tdb, ctx, "Hero", "Alpha pack shot", {
        assetType: "image",
        modulePayload: { src: "https://cdn.example.com/alpha.png", alt: "Alpha pack", width: 400 },
      });
      const cta = await approvedModule(ctx.tdb, ctx, "CTA", "Request a visit", {
        assetType: "cta",
        modulePayload: { href: "https://alpha.example.com/request" },
      });
      const claim = await approvedModule(ctx.tdb, ctx, "Claim",
        "Alpha achieves high clinical cure rates.", {
          assetType: "claim_block",
          modulePayload: { claim_id: ctx.claims.efficacyAlpha },
        });

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [head, img, claim, cta],
      });
      const { html } = await renderDocumentEmail(ctx.tdb, d);

      assert.match(html, /<h1[^>]*>Big News<\/h1>/);
      // The width ATTRIBUTE as well as the style — Outlook's engine reads the
      // attribute and ignores the CSS.
      assert.match(html, /<img[^>]+src="https:\/\/cdn\.example\.com\/alpha\.png"/);
      assert.match(html, /<img[^>]+width="400"/);
      assert.match(html, /<img[^>]+alt="Alpha pack"/);
      // A claim block renders the module's OWN approved text, never a live join
      // to claims.claim_text — what was approved must not change underneath a
      // document that already carries it.
      assert.ok(html.includes("Alpha achieves high clinical cure rates."));
      // A CTA with an approved link renders as a real anchor — a button that
      // goes nowhere is not a call to action.
      assert.match(html, /<a href="https:\/\/alpha\.example\.com\/request" style="[^"]*background-color/);
      assert.ok(html.includes("Request a visit"));
      // A styled <a>, never a <button>: several mail clients strip form
      // controls entirely.
      assert.equal(/<button/i.test(html), false);
    });
  });

  it("produces a plain-text alternative from the same blocks in the same order", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const head = await approvedModule(ctx.tdb, ctx, "H", "Once-daily Alpha", {
        assetType: "headline",
      });
      const img = await approvedModule(ctx.tdb, ctx, "Hero", "Alpha pack shot", {
        assetType: "image",
        modulePayload: { src: "https://cdn.example.com/a.png", alt: "Alpha pack" },
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [head, img] });

      const { text } = await renderDocumentEmail(ctx.tdb, d);
      assert.ok(text.startsWith("Once-daily Alpha"));
      // An image has no text, so its ALT stands in — which is also what a
      // recipient with images blocked actually sees.
      assert.ok(text.includes("[Alpha pack]"));
      assert.equal(/<[a-z]/i.test(text), false, "the text alternative must carry no markup");
    });
  });

  it("escapes module text rather than trusting it as markup", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const m = await approvedModule(ctx.tdb, ctx, "Tricky",
        'Alpha & Beta <script>alert("x")</script> "quoted"');
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const { html } = await renderDocumentEmail(ctx.tdb, d);
      // Module content is reviewer-approved PROSE, not markup. It reaches a
      // mail client, so an unescaped `<` would at best break the layout.
      assert.equal(html.includes("<script>"), false);
      assert.ok(html.includes("&lt;script&gt;"));
      assert.ok(html.includes("Alpha &amp; Beta"));
      assert.equal(escapeHtml("<b>&"), "&lt;b&gt;&amp;");
    });
  });

  it("splits blank-line-separated copy into paragraphs rather than one wall of text", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const m = await approvedModule(ctx.tdb, ctx, "Two Paras",
        "First paragraph.\n\nSecond paragraph.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const { html } = await renderDocumentEmail(ctx.tdb, d);
      // HTML collapses whitespace, so without this the two paragraphs would
      // render as one run-on line.
      const paras = html.match(/<p style="[^"]*">/g) ?? [];
      assert.equal(paras.length, 2);
      assert.ok(html.includes("First paragraph."));
      assert.ok(html.includes("Second paragraph."));
    });
  });

  it("renders an empty email without blowing up", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const { html, text, blockCount } = await renderDocumentEmail(ctx.tdb, d);
      assert.equal(blockCount, 0);
      assert.equal(text, "");
      // Still a complete, valid document — an author opening a new email sees
      // the empty shell, not an error.
      assert.match(html, /<html[\s>]/i);
      assert.match(html, /<\/html>/i);
    });
  });
});

// ---------------------------------------------------------------------------
describe("email builder — the styling is genuinely inline", () => {
  it("puts every declaration in a style attribute and emits no stylesheet at all", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const head = await approvedModule(ctx.tdb, ctx, "H", "Once-daily Alpha", {
        assetType: "headline",
      });
      const body = await approvedModule(ctx.tdb, ctx, "B", "Alpha works.");
      const cta = await approvedModule(ctx.tdb, ctx, "C", "Request a visit", { assetType: "cta" });
      const img = await approvedModule(ctx.tdb, ctx, "I", "Pack", {
        assetType: "image", modulePayload: { src: "https://cdn.example.com/a.png" },
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [head, body, cta, img],
      });

      const { html } = await renderDocumentEmail(ctx.tdb, d);

      // THE CLAIM: no stylesheet and no classes anywhere. Asserting that the
      // CSS is "inline" is worth nothing unless something checks that a
      // stylesheet has not crept back in — Gmail's web client strips <style>
      // blocks, so such a regression would look perfect in every preview and
      // arrive unstyled in the client that matters most.
      assert.deepEqual(findStylesheets(html), [],
        "the rendered email must contain no <style> element");
      assert.deepEqual(findClassAttributes(html), [],
        "the rendered email must contain no class attributes");
      assert.equal(/<link[^>]+stylesheet/i.test(html), false);

      // AND the styles really are present, on the elements that need them —
      // otherwise "no stylesheet" would be satisfied by emitting no CSS at all.
      assert.match(html, /<h1 style="[^"]*font-family:[^"]*"/);
      assert.match(html, /<h1 style="[^"]*font-size:24px/);
      assert.match(html, /<p style="[^"]*line-height:[^"]*"/);
      assert.match(html, /<a href="[^"]*" style="[^"]*background-color:[^"]*"|<span style="[^"]*background-color:[^"]*"/);
      assert.match(html, /<img[^>]+style="[^"]*display:block/);
      // Every <td> that carries a block also carries its padding inline.
      assert.match(html, /<td style="padding:/);
    });
  });

  it("uses the table skeleton and the attributes Outlook actually reads", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const m = await approvedModule(ctx.tdb, ctx, "B", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const { html } = await renderDocumentEmail(ctx.tdb, d);
      // Nested tables in normal flow, not absolutely-positioned divs — the
      // whole reason this is a separate renderer from the Fabric.js canvas.
      assert.equal(/position\s*:\s*absolute/i.test(html), false);
      assert.match(html, /<table[^>]+cellpadding="0"[^>]*cellspacing="0"[^>]*border="0"/);
      // role="presentation" so a screen reader does not announce the layout
      // tables as data tables.
      assert.match(html, /<table[^>]+role="presentation"/);
      assert.match(html, /bgcolor="/);
      assert.ok(html.includes(`width="${DEFAULT_EMAIL_WIDTH}"`));
    });
  });

  it("honours a custom width and never lets an image exceed the body", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const img = await approvedModule(ctx.tdb, ctx, "Wide", "Pack", {
        assetType: "image",
        // The module asks for 1800px. The email body is 480px wide.
        modulePayload: { src: "https://cdn.example.com/a.png", width: 1800 },
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [img] });

      const { html } = await renderDocumentEmail(ctx.tdb, d, { width: 480 });
      assert.ok(html.includes('width="480"'));
      const m = html.match(/<img[^>]+width="(\d+)"/);
      assert.ok(m);
      assert.ok(Number(m![1]) <= 480, `image width ${m![1]} must not exceed the body`);

      // An out-of-range width falls back to the safe default rather than
      // producing an email nothing can render.
      const wild = await renderDocumentEmail(ctx.tdb, d, { width: 9000 });
      assert.ok(wild.html.includes(`width="${DEFAULT_EMAIL_WIDTH}"`));
    });
  });

  it("escapes the subject into the title", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const { html, subject } = await renderDocumentEmail(ctx.tdb, d, {
        subject: 'Alpha & "Beta" <news>',
      });
      assert.equal(subject, 'Alpha & "Beta" <news>');
      assert.ok(html.includes("<title>Alpha &amp; &quot;Beta&quot; &lt;news&gt;</title>"));
    });
  });
});

// ---------------------------------------------------------------------------
describe("email builder — drifted modules are visible, not hidden", () => {
  it("includes a withdrawn module in a preview and reports it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const good = await approvedModule(ctx.tdb, ctx, "Good", "GOOD COPY");
      const retire = await approvedModule(ctx.tdb, ctx, "Retire", "RETIRED COPY");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [good, retire] });
      await transitionTextAsset(ctx.tdb, retire, "withdrawn", ctx.users.medical, "superseded");

      // An author must be able to see what is actually in the document,
      // including the block that stopped being approved this morning. Hiding it
      // would show them an email that does not exist.
      const preview = await renderDocumentEmail(ctx.tdb, d);
      assert.equal(preview.blockCount, 2);
      assert.ok(preview.html.includes("RETIRED COPY"));
      assert.deepEqual(preview.driftedModules.map((m) => m.name), ["Retire"]);
      assert.equal(preview.driftedModules[0]!.module_status, "withdrawn");
    });
  });

  it("can render with drifted modules excluded, for a caller that must not ship them", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const good = await approvedModule(ctx.tdb, ctx, "Good", "GOOD COPY");
      const retire = await approvedModule(ctx.tdb, ctx, "Retire", "RETIRED COPY");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [good, retire] });
      await transitionTextAsset(ctx.tdb, retire, "withdrawn", ctx.users.medical, "superseded");

      const strict = await renderDocumentEmail(ctx.tdb, d, { includeDrifted: false });
      assert.equal(strict.blockCount, 1);
      assert.ok(strict.html.includes("GOOD COPY"));
      assert.equal(strict.html.includes("RETIRED COPY"), false);
      assert.deepEqual(strict.driftedModules, []);
    });
  });
});

// ---------------------------------------------------------------------------
describe("email builder — tenant isolation", () => {
  it("cannot render another tenant's document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const m = await approvedModule(ctx.tdb, ctx, "B", "SECRET COPY");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);

      // Through the wrapper the document does not exist, so the render refuses
      // rather than returning an empty-but-successful email that would look
      // like a legitimately empty draft.
      await assert.rejects(
        () => renderDocumentEmail(otdb, d),
        (e: unknown) => /not found/.test((e as Error).message),
      );
    });
  });

  it("renders only the composition belonging to the asking tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await emailDoc(ctx.tdb, ctx);
      const m = await approvedModule(ctx.tdb, ctx, "B", "TENANT ONE COPY");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const rendered = await renderDocumentEmail(ctx.tdb, d);
      assert.ok(rendered.html.includes("TENANT ONE COPY"));

      // The module text lives in tenant 1's library; nothing in the renderer
      // reads across tenants, and the composition query is wrapper-scoped.
      const leaked = await ctx.db.all<{ id: number }>(
        "SELECT id FROM document_modules WHERE tenant_id <> $1", [TENANT_ID],
      );
      assert.equal(leaked.length, 0);
    });
  });
});
