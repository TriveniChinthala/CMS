import { existsSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { load as loadYaml } from "js-yaml";
import swaggerUi from "swagger-ui-express";

const router: IRouter = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Bundled server: build.mjs copies openapi.yaml next to dist/index.mjs.
// Unbundled (tsx running src/routes/docs.ts directly): read straight from
// the source-of-truth in lib/api-spec.
const specCandidates = [
  path.resolve(__dirname, "openapi.yaml"),
  path.resolve(__dirname, "..", "..", "..", "lib", "api-spec", "openapi.yaml"),
];
const specPath = specCandidates.find(existsSync);
if (!specPath) {
  throw new Error(`openapi.yaml not found in any of: ${specCandidates.join(", ")}`);
}
const spec = loadYaml(readFileSync(specPath, "utf8")) as Record<string, unknown>;

// Any signed-in user (tenant user or super admin) can browse the docs; the
// spec describes internal admin/platform endpoints too, so this stays
// gated rather than public.
function requireAnyAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.userType === "user" || req.session?.userType === "admin") {
    next();
    return;
  }
  res.status(401).json({ error: "unauthenticated" });
}

router.use("/docs", requireAnyAuth);
router.get("/docs.json", requireAnyAuth, (_req, res) => res.json(spec));
router.use("/docs", swaggerUi.serve, swaggerUi.setup(spec));

export default router;
