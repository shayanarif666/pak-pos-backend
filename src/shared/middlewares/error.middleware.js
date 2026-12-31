import { logger } from "../../config/logger.js"
import { errorText } from "../utils/errorText.util.js"

export function errorMiddleware(err, req, res, _next) {
  // A value the database refuses (too large, too long…) is the request's fault: 400 with plain words.
  const { message: text, dataError } = errorText(err)
  const statusCode = err.statusCode || (dataError ? 400 : 500)
  const message = statusCode === 500 && process.env.NODE_ENV !== "development" ? "Internal server error" : text

  if (statusCode >= 500 || (dataError && text !== err.message)) {
    logger.error(err.message, { stack: err.stack, path: req.path })
  }

  res.status(statusCode).json({
    success: false,
    message,
    errors: null,
    ...(err.data !== undefined ? { data: err.data } : {}),
    // The stack only on a developer's machine (NODE_ENV=development set on purpose) — never on a
    // deployed server, even one started without NODE_ENV.
    ...(process.env.NODE_ENV === "development" ? { stack: err.stack } : {}),
  })
}
