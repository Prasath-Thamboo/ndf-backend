// models/user.model.js
import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    passwordHash: { type: String, required: true },

    accountType: {
      type: String,
      enum: ["solo", "company"],
      required: true,
      index: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
      index: true,
    },

    role: {
      type: String,
      enum: ["employee", "manager", "owner", "admin"],
      default: "manager",
      index: true,
    },

    isActive: { type: Boolean, default: true },

    // Réinitialisation du mot de passe : seul le hash SHA-256 du jeton est stocké
    passwordResetTokenHash: { type: String, default: null, select: false },
    passwordResetExpires: { type: Date, default: null, select: false },

    // Confirmation de l'email. Défaut true : les comptes créés avant cette
    // fonctionnalité (champ absent) sont considérés comme confirmés ;
    // l'inscription pose explicitement false.
    emailVerified: { type: Boolean, default: true },
    emailVerificationTokenHash: { type: String, default: null, select: false },
    emailVerificationExpires: { type: Date, default: null, select: false },
    emailVerificationSentAt: { type: Date, default: null, select: false },

    // Les tokens de session émis avant cette date sont refusés
    passwordChangedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model("User", userSchema);
