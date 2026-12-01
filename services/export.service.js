// services/export.service.js
// Export des notes de frais : périmètre selon le rôle, filtres (période, statut),
// génération CSV (Excel FR) et PDF.
import PDFDocument from "pdfkit";
import Expense from "../models/expense.model.js";
import Company from "../models/company.model.js";
import { isLead } from "../utils/roles.js";

export const EXPORT_STATUSES = ["pending", "approved", "rejected", "reimbursed"];

const STATUS_LABELS = {
  pending: "En attente",
  approved: "Approuvée",
  rejected: "Refusée",
  reimbursed: "Remboursée",
};
const STATUS_PLURAL = {
  pending: "en attente",
  approved: "approuvées (à rembourser)",
  rejected: "refusées",
  reimbursed: "remboursées",
};
const CATEGORY_LABELS = {
  transport: "Transport",
  repas: "Repas",
  hébergement: "Hébergement",
  autre: "Autre",
};

class ExportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export { ExportError };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDay(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value);
  const d = new Date(`${s}T00:00:00.000Z`);
  if (!DAY_RE.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new ExportError(400, `${label} invalide (format attendu : AAAA-MM-JJ)`);
  }
  return d;
}

/**
 * Filtres communs au téléchargement et à l'email.
 * dateFrom / dateTo : jours inclus (AAAA-MM-JJ) ; status : "all" ou un statut.
 * Statut par défaut : tout pour un solo, notes approuvées pour une entreprise.
 */
export function parseExportFilters(src, dbUser) {
  const from = parseDay(src?.dateFrom, "Date de début");
  const to = parseDay(src?.dateTo, "Date de fin");
  if (from && to && from > to) {
    throw new ExportError(400, "La date de début doit précéder la date de fin");
  }

  let status = src?.status ? String(src.status) : null;
  if (!status) status = dbUser.accountType === "solo" ? "all" : "approved";
  if (status !== "all" && !EXPORT_STATUSES.includes(status)) {
    throw new ExportError(400, "Statut invalide");
  }
  return { from, to, status };
}

/** Solo : ses notes ; entreprise : toute l'entreprise, réservé au manager / patron. */
function scopeFilter(dbUser) {
  if (dbUser.accountType === "solo") return { user: dbUser._id };
  if (!isLead(dbUser.role)) throw new ExportError(403, "Action réservée au manager");
  if (!dbUser.companyId) throw new ExportError(400, "Utilisateur sans entreprise");
  return { companyId: dbUser.companyId };
}

const fmtDay = (d) =>
  d ? new Date(d).toLocaleDateString("fr-FR", { timeZone: "UTC" }) : "";
const fmtDateTime = (d) =>
  d ? new Date(d).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) : "";
const round2 = (n) => Math.round(n * 100) / 100;
const amountFr = (n) => (Number(n) || 0).toFixed(2).replace(".", ",");
export const eur = (n) => `${amountFr(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} €`;
const isoDay = (d) => (d ? d.toISOString().slice(0, 10) : "");

/** Charge les notes à exporter et les infos d'en-tête. */
export async function loadExport(dbUser, filters) {
  const filter = scopeFilter(dbUser);
  if (filters.status !== "all") filter.status = filters.status;
  if (filters.from || filters.to) {
    filter.date = {};
    if (filters.from) filter.date.$gte = filters.from;
    if (filters.to) filter.date.$lt = new Date(filters.to.getTime() + 86400000);
  }

  const expenses = await Expense.find(filter)
    .populate("user", "name email")
    .populate("validatedBy", "name email")
    .populate("reimbursedBy", "name email")
    .sort({ date: 1, createdAt: 1 });

  const isCompany = dbUser.accountType !== "solo";
  let ownerLabel;
  if (isCompany) {
    const company = await Company.findById(dbUser.companyId).select("name");
    ownerLabel = `Entreprise : ${company?.name || "—"}`;
  } else {
    ownerLabel = `Utilisateur : ${dbUser.name || ""}${dbUser.email ? ` (${dbUser.email})` : ""}`;
  }

  let periodLabel = "Toutes les dates";
  if (filters.from && filters.to) periodLabel = `Du ${fmtDay(filters.from)} au ${fmtDay(filters.to)}`;
  else if (filters.from) periodLabel = `À partir du ${fmtDay(filters.from)}`;
  else if (filters.to) periodLabel = `Jusqu'au ${fmtDay(filters.to)}`;

  const statusLabel =
    filters.status === "all" ? "Tous les statuts" : `Notes ${STATUS_PLURAL[filters.status]}`;

  const total = round2(expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0));

  // Sous-totaux par statut, utiles quand l'export mélange les statuts
  let breakdown = "";
  if (filters.status === "all") {
    const parts = EXPORT_STATUSES.map((st) => {
      const sum = expenses
        .filter((e) => (e.status || "pending") === st)
        .reduce((s, e) => s + (Number(e.amount) || 0), 0);
      return sum ? `${STATUS_PLURAL[st]} : ${eur(round2(sum))}` : null;
    }).filter(Boolean);
    if (parts.length > 1) breakdown = `dont ${parts.join(" · ")}`;
  }

  const fileBase = [
    "notes-de-frais",
    filters.from ? isoDay(filters.from) : null,
    filters.to ? isoDay(filters.to) : null,
  ]
    .filter(Boolean)
    .join("_");

  return { expenses, isCompany, ownerLabel, periodLabel, statusLabel, total, breakdown, fileBase };
}


function rows(data) {
  return data.expenses.map((e) => ({
    date: fmtDay(e.date),
    title: e.title || "",
    category: CATEGORY_LABELS[e.category] || e.category || "",
    amount: Number(e.amount) || 0,
    status: STATUS_LABELS[e.status] || e.status || "",
    employee: e.user?.name || "",
    email: e.user?.email || "",
    description: e.description || "",
    validatedBy: e.validatedBy?.name || e.validatedBy?.email || "",
    validatedAt: fmtDateTime(e.validatedAt),
    rejectionReason: e.rejectionReason || "",
    reimbursedAt: fmtDateTime(e.reimbursedAt),
    reimbursedBy: e.reimbursedBy?.name || e.reimbursedBy?.email || "",
    receipt: e.receipt?.path ? "Oui" : "Non",
  }));
}

// ---------- CSV ----------

// Point-virgule + virgule décimale + BOM : s'ouvre directement dans Excel FR.
function csvCell(value) {
  let s = String(value ?? "");
  // Neutralise les formules (injection CSV) dans les champs saisis
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[";\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsv(data) {
  const header = ["Date", "Titre", "Catégorie", "Montant (EUR)", "Statut"];
  if (data.isCompany) header.push("Employé", "Email");
  header.push(
    "Description",
    "Validée / refusée par",
    "Date de décision",
    "Motif de refus",
    "Remboursée le",
    "Remboursée par",
    "Justificatif"
  );

  const lines = [header.map(csvCell).join(";")];
  for (const r of rows(data)) {
    const cells = [r.date, r.title, r.category, amountFr(r.amount), r.status];
    if (data.isCompany) cells.push(r.employee, r.email);
    cells.push(
      r.description,
      r.validatedBy,
      r.validatedAt,
      r.rejectionReason,
      r.reimbursedAt,
      r.reimbursedBy,
      r.receipt
    );
    lines.push(cells.map(csvCell).join(";"));
  }
  return Buffer.from("\uFEFF" + lines.join("\r\n") + "\r\n", "utf8");
}

// ---------- PDF ----------


export function toPdf(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;

    // En-tête
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#0f172a").text("Notes de frais", left, 36);
    doc.moveDown(0.3).font("Helvetica").fontSize(10).fillColor("#334155");
    doc.text(data.ownerLabel);
    doc.text(`${data.periodLabel} · ${data.statusLabel}`);
    doc.text(`Généré le ${fmtDateTime(new Date())}`);
    doc.moveDown(0.8);

    // Colonnes (largeurs relatives)
    const cols = [
      { key: "date", label: "Date", w: 62 },
      { key: "title", label: "Titre", w: 150 },
      { key: "category", label: "Catégorie", w: 72 },
    ];
    if (data.isCompany) cols.push({ key: "employee", label: "Employé", w: 110 });
    cols.push(
      { key: "status", label: "Statut", w: 64 },
      { key: "detail", label: "Description / motif", w: 0 },
      { key: "receipt", label: "Justif.", w: 40 },
      { key: "amount", label: "Montant", w: 72, align: "right" }
    );
    const fixed = cols.reduce((s, c) => s + c.w, 0);
    cols.find((c) => c.key === "detail").w = Math.max(80, width - fixed);

    const pad = 4;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 20;

    const drawRow = (values, { bold = false, fill = null, isHeader = false } = {}) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5);
      const heights = cols.map((c) =>
        doc.heightOfString(String(values[c.key] ?? ""), { width: c.w - pad * 2 })
      );
      const h = Math.max(...heights) + pad * 2;
      if (doc.y + h > bottom()) {
        doc.addPage();
        doc.y = doc.page.margins.top;
        if (!isHeader) drawHeader();
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5);
      }
      const y = doc.y;
      if (fill) doc.rect(left, y, width, h).fill(fill);
      doc.fillColor("#0f172a");
      let x = left;
      for (const c of cols) {
        doc.text(String(values[c.key] ?? ""), x + pad, y + pad, {
          width: c.w - pad * 2,
          align: c.align || "left",
        });
        x += c.w;
      }
      doc.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.5).strokeColor("#cbd5e1").stroke();
      doc.y = y + h;
    };

    const header = Object.fromEntries(cols.map((c) => [c.key, c.label]));
    const drawHeader = () => drawRow(header, { bold: true, fill: "#e2e8f0", isHeader: true });

    drawHeader();
    const list = rows(data);
    list.forEach((r, i) => {
      const detail = [r.description, r.rejectionReason && `Motif de refus : ${r.rejectionReason}`]
        .filter(Boolean)
        .join("\n");
      drawRow(
        { ...r, detail, amount: eur(r.amount) },
        { fill: i % 2 ? "#f8fafc" : null }
      );
    });
    if (!list.length) {
      doc.moveDown().font("Helvetica-Oblique").fontSize(10).text("Aucune note sur cette sélection.", left);
    }

    doc.moveDown(0.8).font("Helvetica-Bold").fontSize(11).fillColor("#0f172a");
    doc.text(`${list.length} note${list.length > 1 ? "s" : ""} · Total : ${eur(data.total)}`, left, doc.y, {
      width,
      align: "right",
    });
    if (data.breakdown) {
      doc.font("Helvetica").fontSize(9).fillColor("#475569");
      doc.text(data.breakdown, left, doc.y + 2, { width, align: "right" });
    }

    doc.end();
  });
}
