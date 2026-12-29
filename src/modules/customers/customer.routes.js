import { Router } from "express"
import { authMiddleware } from "../../shared/middlewares/auth.middleware.js"
import { authorize } from "../../shared/middlewares/authorize.middleware.js"
import {
  requireTenantStore,
  tenantMiddleware,
} from "../../shared/middlewares/tenant.middleware.js"
import { requestScope } from "../../shared/middlewares/requestScope.middleware.js"
import { validate } from "../../shared/middlewares/validate.middleware.js"
import {
  parseCreateCustomer,
  parseCreditEntry,
  parsePatchCustomer,
} from "./customer.validation.js"
import {
  addCredit,
  create,
  createBulk,
  getOne,
  list,
  listCredit,
  patch,
  patchBulk,
  remove,
} from "./customer.controller.js"
import * as payments from "./customerPayment.controller.js"
import { bulkPatch } from "../../shared/middlewares/bulkPatch.middleware.js"
import { bulkDelete } from "../../shared/utils/bulkDelete.util.js"

const router = Router()

// PATCH /bulk takes the body of its POST (storeId, items[] with the POST field names).
const PATCH_BODY = bulkPatch()

router.use(
  authMiddleware,
  authorize("store_admin", "manager", "cashier"),
  tenantMiddleware,
  requireTenantStore
)

router.get("/", list)
router.post("/", requestScope(), validate(parseCreateCustomer), create)
router.post("/bulk", requestScope({ itemLocation: true }), createBulk)
// Bulk update (POS offline sync): items[] = [{ id (customer number), ...fields }].
router.patch("/bulk", ...PATCH_BODY, patchBulk)
// Udhaar payments (wasooli). DELETE cancels one: the customer owes it again, its cash leaves the batch.
router.get("/payments", payments.list)
router.post("/payments/bulk", requestScope(), payments.createBulk)
router.get("/payments/:id", payments.getOne)
router.delete("/payments/bulk", authorize("store_admin", "manager"), bulkDelete(payments.cancel, "Payments Cancelled"))
router.delete("/payments/:id", authorize("store_admin", "manager"), payments.cancel)
router.get("/:id/credit", listCredit)
router.post("/:id/credit", validate(parseCreditEntry), addCredit)
router.get("/:id", getOne)
router.patch("/:id", validate(parsePatchCustomer), patch)
// Soft delete (admin / manager): { items: [{ id }] } for many at once.
router.delete("/bulk", authorize("store_admin", "manager"), bulkDelete(remove, "Customers Deleted"))
router.delete("/:id", authorize("store_admin", "manager"), remove)

export default router
