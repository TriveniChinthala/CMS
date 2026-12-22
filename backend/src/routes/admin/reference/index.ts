import { Router, type IRouter } from "express";
import therapyAreasRouter from "./therapy-areas";
import countriesRouter from "./countries";
import regulatoryAuthoritiesRouter from "./regulatory-authorities";
import skusRouter from "./skus";
import productsRouter from "./products";
import skuTemplatesRouter from "./sku-templates";
import contentTypesRouter from "./content-types";
import divisionsRouter from "./divisions";
import businessUnitsRouter from "./business-units";
import methodsOfDeliveryRouter from "./methods-of-delivery";
import languagesRouter from "./languages";
import documentCategoriesRouter from "./document-categories";

// brands + molecules + pi-documents are mounted in admin/index.ts (open GET; admin writes).

const router: IRouter = Router();

router.use("/therapy-areas", therapyAreasRouter);
router.use("/countries", countriesRouter);
router.use("/regulatory-authorities", regulatoryAuthoritiesRouter);
router.use("/skus", skusRouter);
router.use("/products", productsRouter);
router.use("/sku-templates", skuTemplatesRouter);
router.use("/content-types", contentTypesRouter);
router.use("/divisions", divisionsRouter);
router.use("/business-units", businessUnitsRouter);
router.use("/methods-of-delivery", methodsOfDeliveryRouter);
router.use("/languages", languagesRouter);
// Roadmap #12 — security categories. Admin-only, like the rest of this mount.
router.use("/document-categories", documentCategoriesRouter);

export default router;
