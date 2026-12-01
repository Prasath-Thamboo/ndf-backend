// models/expense.model.js
import mongoose from "mongoose";

const expenseSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    // ✅ Nouveau: rattachement société (null si solo)
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
      index: true,
    },

    title: { type: String, required: true },
    amount: { type: Number, required: true },
    date: { type: Date, required: true },

    category: {
      type: String,
      enum: ["transport", "repas", "hébergement", "autre"],
      default: "autre",
    },

    description: String,

    receipt: {
      filename: String,
      originalName: String,
      mimeType: String,
      // "local" : path = chemin dans uploads/ ; "s3" : path = clé de l'objet
      storage: { type: String, enum: ["local", "s3"], default: undefined },
      path: String,
      size: Number,
    },

    createdByAI: { type: Boolean, default: false },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "reimbursed"],
      default: "pending",
      index: true,
    },

    // ✅ Nouveau: validation/refus
    validatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    validatedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: "" },

    // Remboursement (note approuvée → remboursée)
    reimbursedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reimbursedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model("Expense", expenseSchema);
