// routes/user.routes.js
import express from "express";
import {
  registerUser,
  loginUser,
  getMe,
  updateMe,
  changePassword,
  deleteMe,
} from "../controllers/user.controller.js";
import { forgotPassword, resetPassword } from "../controllers/passwordReset.controller.js";
import { verifyEmail, resendVerification } from "../controllers/emailVerification.controller.js";
import { authenticate } from "../middlewares/auth.js";

const router = express.Router();

router.post("/register", registerUser);
router.post("/login", loginUser);
router.get("/me", authenticate, getMe);
router.patch("/me", authenticate, updateMe);
router.delete("/me", authenticate, deleteMe);

// 🔐 changement mot de passe
router.post("/change-password", authenticate, changePassword);

// 🔑 mot de passe oublié
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword);

// ✉️ confirmation de l'adresse email
router.post("/verify-email", verifyEmail);
router.post("/resend-verification", authenticate, resendVerification);

export default router;
