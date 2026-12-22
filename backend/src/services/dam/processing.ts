import { db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { generateRenditions, regenerateRenditions } from "./rendition-engine.js";
import { autoTagImage } from "./ai-tagger.js";

/**
 * Fire-and-forget half of the upload pipeline. Renditions and AI tagging are
 * slow enough that the upload response must not wait on them. Mirrors how
 * conversionRunner.triggerOfficeConversion is kicked off.
 */
export function runBackgroundAssetProcessing(tenantId: number, assetId: number): void {
  void (async () => {
    try {
      const result = await generateRenditions(db, tenantId, assetId);
      logger.info(
        { assetId, generated: result.generated, skipped: result.skipped },
        "dam: renditions generated",
      );
    } catch (err) {
      logger.error({ assetId, err: (err as Error).message }, "dam: background processing failed");
    }
    try {
      const outcome = await autoTagImage(db, tenantId, assetId);
      logger.info({ assetId, outcome: outcome.status }, "dam: ai tagging finished");
    } catch (err) {
      logger.error({ assetId, err: (err as Error).message }, "dam: ai tagging threw");
    }
  })();
}

/** New version replaced the bytes — drop stale renditions and rebuild. */
export function triggerRenditionRegeneration(tenantId: number, assetId: number): void {
  void (async () => {
    try {
      const result = await regenerateRenditions(db, tenantId, assetId);
      logger.info(
        { assetId, generated: result.generated, skipped: result.skipped },
        "dam: renditions regenerated",
      );
    } catch (err) {
      logger.error({ assetId, err: (err as Error).message }, "dam: rendition regeneration failed");
    }
  })();
}
