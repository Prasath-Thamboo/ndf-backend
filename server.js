// server.js
// 🔥 CHARGER DOTENV AVANT TOUT
import "./load-env.js";

import mongoose from "mongoose";

import { checkEnv } from "./config/checkEnv.js";
import { STORAGE_DRIVER } from "./services/storage.service.js";
import app from "./app.js";
import { ensureCompanyOwners } from "./services/migrations.js";

checkEnv();

mongoose
  .connect(process.env.MONGO_URI)
  .then(async () => {
    await ensureCompanyOwners();
    app.listen(process.env.PORT || 4000, () =>
      console.log(
        `Backend running on port ${process.env.PORT || 4000} (stockage : ${STORAGE_DRIVER})`
      )
    );
  })
  .catch((err) => {
    console.error("MongoDB connection error:", err);
    process.exit(1);
  });
