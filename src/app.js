import express from "express"
import cors from "cors"
import helmet from "helmet"
import compression from "compression"
import morgan from "morgan"
import apiRoutes from "./routes/index.js"
import { notFoundMiddleware } from "./shared/middlewares/notFound.middleware.js"
import { errorMiddleware } from "./shared/middlewares/error.middleware.js"
import { env } from "./config/env.js"
import { requestContext } from "./realtime/requestContext.js"

export function createApp() {
  const app = express()

  // Railway / Vercel sit in front of the API: use the client IP from X-Forwarded-For,
  // otherwise every request looks like it came from the proxy.
  app.set("trust proxy", 1)

  app.use(helmet())
  app.use(cors())
  app.use(compression())
  app.use(express.json())
  app.use(express.urlencoded({ extended: true }))
  // After the body parsers (they lose it): which request / till a change comes from (realtime/publish.js).
  app.use(requestContext)

  if (env.NODE_ENV !== "production") {
    app.use(morgan("dev"))
  }

  app.use("/api", apiRoutes)
  app.use(notFoundMiddleware)
  app.use(errorMiddleware)

  return app
}
