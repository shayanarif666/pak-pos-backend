import { Router } from "express"
import { authMiddleware } from "../../shared/middlewares/auth.middleware.js"
import { authorize } from "../../shared/middlewares/authorize.middleware.js"
import { requireTenantStore, tenantMiddleware } from "../../shared/middlewares/tenant.middleware.js"
import { events } from "./sync.controller.js"

const router = Router()

// Real-time sync: the tills (any staff role) and, later, the dashboard. A manager / cashier: their own location.
router.use(authMiddleware, authorize("store_admin", "manager", "cashier"), tenantMiddleware, requireTenantStore)

router.get("/events", events)

export default router
