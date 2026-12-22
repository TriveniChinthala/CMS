import { Router, type IRouter } from "express";
import { requireUser } from "../../middleware/auth.js";
import aiTaggingRouter from "./ai-tagging.js";
import assetsRouter from "./assets.js";
import rightsRouter from "./rights.js";
import collectionsRouter from "./collections.js";
import captionsRouter from "./captions.js";
import distributionRouter from "./distribution.js";
import analyticsRouter from "./analytics.js";

/**
 * Session-authenticated DAM API, mounted at /api/dam. Public DAM surfaces
 * (share links, CDN) live in their own routers mounted before this one so
 * the router-wide requireUser here never swallows them.
 */
const router: IRouter = Router();

router.use(requireUser);
router.use(aiTaggingRouter);
router.use(rightsRouter);
router.use(collectionsRouter);
router.use(captionsRouter);
router.use(distributionRouter);
router.use(analyticsRouter);
router.use(assetsRouter);

export default router;
