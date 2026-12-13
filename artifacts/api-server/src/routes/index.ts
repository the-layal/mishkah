import { Router, type IRouter } from "express";
import healthRouter from "./health";
import lampRouter from "./lamp";

const router: IRouter = Router();

router.use(healthRouter);
router.use(lampRouter);

export default router;
