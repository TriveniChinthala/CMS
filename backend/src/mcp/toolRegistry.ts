// Single source of truth for the 9 MCP tools' names/descriptions/schemas —
// shared by server.ts (MCP protocol registration) and
// routes/admin/ai-playground.ts (Phase 5's in-app tool tester), so both
// surfaces can never drift out of sync with each other.
import { z } from "zod";
import {
  McpToolError,
  searchApprovedContent,
  getBrandGuidelines,
  getRegulatoryRules,
  checkClaimCompliance,
  getDocumentDetails,
  listBrands,
  getPIDocument,
  saveDraftToCms,
  getDocumentAuditTrail,
  type McpToolContext,
} from "./tools.js";

export type ToolFn = (ctx: McpToolContext, args: Record<string, unknown>) => Promise<unknown>;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  run: ToolFn;
}

export { McpToolError };

export const TOOLS: ToolDef[] = [
  {
    name: "search_approved_content",
    description: "Search approved, non-expired promotional/non-promotional documents by title or content.",
    inputSchema: {
      query: z.string().min(1),
      brandId: z.number().int().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    run: searchApprovedContent as unknown as ToolFn,
  },
  {
    name: "get_brand_guidelines",
    description: "Get brand voice/tone guidelines (preferred and prohibited terms) for a brand.",
    inputSchema: { brandId: z.number().int() },
    run: getBrandGuidelines as unknown as ToolFn,
  },
  {
    name: "get_regulatory_rules",
    description: "Get promotional-claim regulatory rules for a country.",
    inputSchema: { countryCode: z.string().length(3) },
    run: getRegulatoryRules as unknown as ToolFn,
  },
  {
    name: "check_claim_compliance",
    description: "Heuristically screen a promotional claim against a country's regulatory rules. Not a substitute for Medical/Legal/Regulatory review.",
    inputSchema: { claimText: z.string().min(1), countryCode: z.string().length(3) },
    run: checkClaimCompliance as unknown as ToolFn,
  },
  {
    name: "get_document_details",
    description: "Get a document's metadata, current stage, and current version data.",
    inputSchema: { documentId: z.number().int() },
    run: getDocumentDetails as unknown as ToolFn,
  },
  {
    name: "list_brands",
    description: "List brands (optionally filtered by therapy area), with their molecule and therapy area.",
    inputSchema: { therapyAreaId: z.number().int().optional() },
    run: listBrands as unknown as ToolFn,
  },
  {
    name: "get_pi_document",
    description: "Get the latest Prescribing Information document for a brand + country.",
    inputSchema: { brandId: z.number().int(), countryCode: z.string().length(3) },
    run: getPIDocument as unknown as ToolFn,
  },
  {
    name: "save_draft_to_cms",
    description: "Create a new draft document in the CMS, attributed to a given active user of this tenant.",
    inputSchema: {
      objectTypeId: z.number().int(),
      title: z.string().min(1),
      brandId: z.number().int().optional(),
      data: z.record(z.string(), z.unknown()).optional(),
      actingUserId: z.number().int(),
    },
    run: saveDraftToCms as unknown as ToolFn,
  },
  {
    name: "get_document_audit_trail",
    description: "Get the recent audit trail (actions, actors, timestamps) for a document.",
    inputSchema: { documentId: z.number().int(), limit: z.number().int().min(1).max(200).optional() },
    run: getDocumentAuditTrail as unknown as ToolFn,
  },
];

export function getToolByName(name: string): ToolDef | undefined {
  return TOOLS.find((t) => t.name === name);
}

// Rough, JSON-serializable description of each param — good enough for the
// playground UI to render a form. Not a full JSON-Schema conversion (zod's
// own .toJSONSchema() would work but is overkill for 9 small, hand-written
// shapes with plain string/number/optional fields).
export function describeToolParams(tool: ToolDef): { name: string; type: string; required: boolean }[] {
  return Object.entries(tool.inputSchema).map(([name, schema]) => {
    const optional = schema.isOptional();
    const inner = optional ? (schema as z.ZodOptional<z.ZodTypeAny>).unwrap() : schema;
    const typeName = inner instanceof z.ZodNumber ? "number"
      : inner instanceof z.ZodString ? "string"
      : inner instanceof z.ZodRecord ? "object"
      : "string";
    return { name, type: typeName, required: !optional };
  });
}
