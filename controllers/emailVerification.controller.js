// controllers/emailVerification.controller.js
// Confirmation de l'adresse email : lien à usage unique, valable 48 heures.
// Un compte non confirmé fonctionne, mais ne peut pas envoyer d'emails depuis l'application.
import crypto from "node:crypto";
import User from "../models/user.model.js";
import { logAudit } from "../services/audit.service.js";
import { sendMail, isMailConfigured, appUrl } from "../services/mail.service.js";

const VERIFY_TTL_MS = 48 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/**
 * Génère un nouveau lien (l'ancien ne marche plus) et l'envoie.
 * Lève une erreur si l'envoi échoue.
 */
export async function sendVerificationEmail(user) {
  const token = crypto.randomBytes(32).toString("hex");
  user.emailVerified = false;
  user.emailVerificationTokenHash = hashToken(token);
  user.emailVerificationExpires = new Date(Date.now() + VERIFY_TTL_MS);
  user.emailVerificationSentAt = new Date();
  await user.save();

  const link = `${appUrl()}/verify-email?token=${token}`;

  if (!isMailConfigured() && process.env.NODE_ENV !== "test") {
    if (process.env.NODE_ENV === "production") {
      console.error("Vérification email : SMTP non configuré, email non envoyé.");
    } else {
      console.warn(`✉️  Lien de confirmation d'email (SMTP non configuré) : ${link}`);
    }
    return;
  }

  await sendMail({
    to: user.email,
    subject: "Confirmez votre adresse email",
    text: [
      `Bonjour ${user.name || ""},`,
      "",
      "Pour confirmer l'adresse email de votre compte Note de frais, cliquez sur le lien ci-dessous (valable 48 heures) :",
      "",
      link,
      "",
      "Si vous n'avez pas créé de compte, ignorez cet email.",
    ].join("\n"),
  });
}

/** Envoi à l'inscription ou au changement d'email : un échec ne bloque pas l'action. */
export async function trySendVerificationEmail(user) {
  try {
    await sendVerificationEmail(user);
  } catch (err) {
    console.error("Vérification email : échec de l'envoi :", err);
  }
}

/**
 * POST /api/auth/verify-email  { token }
 * Public : le lien peut être ouvert sans être connecté.
 */
export async function verifyEmail(req, res) {
  try {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    if (!token) {
      return res.status(400).json({ message: "Lien de confirmation invalide" });
    }

    const user = await User.findOne({
      emailVerificationTokenHash: hashToken(token),
      emailVerificationExpires: { $gt: new Date() },
    });

    if (!user || user.isActive === false) {
      return res.status(400).json({
        message: "Ce lien est invalide ou a expiré. Demandez un nouvel email depuis l'application.",
        code: "VERIFY_TOKEN_INVALID",
      });
    }

    user.emailVerified = true;
    user.emailVerificationTokenHash = null;
    user.emailVerificationExpires = null;
    await user.save();

    await logAudit({
      req,
      actorId: user._id,
      companyId: user.companyId || null,
      action: "user.email.verified",
      targetType: "user",
      targetId: user._id,
      metadata: { email: user.email },
    });

    return res.json({ message: "Adresse email confirmée.", email: user.email });
  } catch (err) {
    console.error("verifyEmail error:", err);
    return res.status(500).json({ message: "Erreur lors de la confirmation" });
  }
}

/**
 * POST /api/auth/resend-verification  (connecté)
 */
export async function resendVerification(req, res) {
  try {
    const user = await User.findById(req.user.id).select("+emailVerificationSentAt");
    if (!user) return res.status(404).json({ message: "Utilisateur introuvable" });

    if (user.emailVerified !== false) {
      return res.status(400).json({ message: "Votre adresse est déjà confirmée." });
    }

    const last = user.emailVerificationSentAt?.getTime() || 0;
    if (Date.now() - last < RESEND_COOLDOWN_MS) {
      return res.status(429).json({
        message: "Un email vient d'être envoyé. Patientez une minute avant de redemander.",
      });
    }

    try {
      await sendVerificationEmail(user);
    } catch (err) {
      console.error("Vérification email : échec de l'envoi :", err);
      return res.status(500).json({
        message: "Impossible d'envoyer l'email pour le moment. Réessayez plus tard.",
      });
    }

    return res.json({ message: `Email de confirmation envoyé à ${user.email}.` });
  } catch (err) {
    console.error("resendVerification error:", err);
    return res.status(500).json({ message: "Erreur lors de l'envoi" });
  }
}
