import { Router } from "express"
import { authMiddleware } from "../../shared/middlewares/auth.middleware.js"
import { authorize } from "../../shared/middlewares/authorize.middleware.js"
import { requireTenantStore, tenantMiddleware } from "../../shared/middlewares/tenant.middleware.js"
import { list, preview, restore } from "./trash.controller.js"

const router = Router()

// Recently Deleted: dashboard only, so it is not in the endpoint docs.
router.use(authMiddleware, tenantMiddleware, requireTenantStore, authorize("store_admin", "manager"))
router.get("/", list)
router.post("/restore", restore)
router.get("/:id", preview)

export default router
