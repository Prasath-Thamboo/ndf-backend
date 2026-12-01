// controllers/passwordReset.controller.js
// Mot de passe oublié : un lien à usage unique, valable 1 heure, est envoyé par email.
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import User from "../models/user.model.js";
import { logAudit } from "../services/audit.service.js";
import { sendMail, isMailConfigured, appUrl } from "../services/mail.service.js";

const RESET_TTL_MS = 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

// Même réponse que l'email existe ou non : on ne révèle pas qui a un compte
const GENERIC_MESSAGE =
  "Si un compte existe pour cette adresse, un email de réinitialisation vient d'être envoyé.";

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/**
 * POST /api/auth/forgot-password  { email }
 */
export async function forgotPassword(req, res) {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.toLowerCase().trim() : "";
    if (!email) {
      return res.status(400).json({ message: "Adresse email requise" });
    }

    const user = await User.findOne({ email });
    if (!user || user.isActive === false) {
      return res.json({ message: GENERIC_MESSAGE });
    }

    const token = crypto.randomBytes(32).toString("hex");
    user.passwordResetTokenHash = hashToken(token);
    user.passwordResetExpires = new Date(Date.now() + RESET_TTL_MS);
    await user.save();

    const link = `${appUrl()}/reset-password?token=${token}`;

    if (!isMailConfigured() && process.env.NODE_ENV !== "test") {
      // sans SMTP : en développement on affiche le lien, en production on le signale
      if (process.env.NODE_ENV === "production") {
        console.error("Mot de passe oublié : SMTP non configuré, email non envoyé.");
      } else {
        console.warn(`🔑 Lien de réinitialisation (SMTP non configuré) : ${link}`);
      }
    } else {
      try {
        await sendMail({
          to: user.email,
          subject: "Réinitialisation de votre mot de passe",
          text: [
            `Bonjour ${user.name || ""},`,
            "",
            "Vous avez demandé à réinitialiser le mot de passe de votre compte Note de frais.",
            "Cliquez sur le lien ci-dessous pour en choisir un nouveau (valable 1 heure) :",
            "",
            link,
            "",
            "Si vous n'êtes pas à l'origine de cette demande, ignorez cet email : votre mot de passe reste inchangé.",
          ].join("\n"),
        });
      } catch (err) {
        console.error("Mot de passe oublié : échec de l'envoi de l'email :", err);
        return res.status(500).json({
          message: "Impossible d'envoyer l'email pour le moment. Réessayez plus tard.",
        });
      }
    }

    await logAudit({
      req,
      actorId: user._id,
      companyId: user.companyId || null,
      action: "user.password.reset_requested",
      targetType: "user",
      targetId: user._id,
      metadata: {},
    });

    return res.json({ message: GENERIC_MESSAGE });
  } catch (err) {
    console.error("forgotPassword error:", err);
    return res.status(500).json({ message: "Erreur lors de la demande de réinitialisation" });
  }
}

/**
 * POST /api/auth/reset-password  { token, password }
 */
export async function resetPassword(req, res) {
  try {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!token) {
      return res.status(400).json({ message: "Lien de réinitialisation invalide" });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        message: `Le mot de passe doit contenir au moins ${MIN_PASSWORD_LENGTH} caractères`,
      });
    }

    const user = await User.findOne({
      passwordResetTokenHash: hashToken(token),
      passwordResetExpires: { $gt: new Date() },
    });

    if (!user || user.isActive === false) {
      return res.status(400).json({
        message: "Ce lien est invalide ou a expiré. Faites une nouvelle demande.",
        code: "RESET_TOKEN_INVALID",
      });
    }

    user.passwordHash = await bcrypt.hash(password, 12);
    user.passwordResetTokenHash = null;
    user.passwordResetExpires = null;
    user.passwordChangedAt = new Date();
    await user.save();

    await logAudit({
      req,
      actorId: user._id,
      companyId: user.companyId || null,
      action: "user.password.reset",
      targetType: "user",
      targetId: user._id,
      metadata: {},
    });

    return res.json({ message: "Mot de passe réinitialisé. Vous pouvez vous connecter." });
  } catch (err) {
    console.error("resetPassword error:", err);
    return res.status(500).json({ message: "Erreur lors de la réinitialisation" });
  }
}
