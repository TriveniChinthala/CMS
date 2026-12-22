import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import {
  getBrandHierarchy,
  listBrands,
  listBrandsForMolecule,
  listMoleculesForTherapyArea,
  listTherapyAreas,
} from "../services/relationalReferenceData.js";

const router: IRouter = Router();
router.use(requireUser);

router.get("/therapy-areas", async (req: Request, res: Response) => {
  res.json(await listTherapyAreas(req.tenantDb!));
});

router.get("/brands", async (req: Request, res: Response) => {
  const rawDivisionId = req.query.division_id;
  let divisionId: number | null = null;
  if (rawDivisionId != null && String(rawDivisionId).trim() !== "") {
    const parsed = Number(rawDivisionId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      res.status(400).json({ status: 400, message: "Please select a valid Division." });
      return;
    }
    divisionId = parsed;
  }
  res.json(await listBrands(req.tenantDb!, { divisionId }));
});

/** Brand → Molecule → Therapy Area hierarchy used to autofill document create. */
router.get("/brands/:brandId/hierarchy", async (req: Request, res: Response) => {
  const brandId = Number(req.params.brandId);
  if (!Number.isInteger(brandId) || brandId <= 0) {
    res.status(400).json({ status: 400, message: "Please select a valid Brand." });
    return;
  }
  const hierarchy = await getBrandHierarchy(req.tenantDb!, brandId);
  if (!hierarchy) {
    res.status(404).json({ status: 404, message: "Brand not found or inactive." });
    return;
  }
  res.json(hierarchy);
});

router.get("/therapy-areas/:therapyAreaId/molecules", async (req: Request, res: Response) => {
  const therapyAreaId = Number(req.params.therapyAreaId);
  if (!Number.isInteger(therapyAreaId) || therapyAreaId <= 0) {
    res.status(400).json({ status: 400, message: "Please select a valid Therapy Area." });
    return;
  }
  res.json(await listMoleculesForTherapyArea(req.tenantDb!, therapyAreaId));
});

router.get("/molecules/:moleculeId/brands", async (req: Request, res: Response) => {
  const moleculeId = Number(req.params.moleculeId);
  if (!Number.isInteger(moleculeId) || moleculeId <= 0) {
    res.status(400).json({ status: 400, message: "Please select a valid Molecule." });
    return;
  }
  res.json(await listBrandsForMolecule(req.tenantDb!, moleculeId));
});

export default router;
