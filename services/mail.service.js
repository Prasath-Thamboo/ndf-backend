// services/mail.service.js
import nodemailer from "nodemailer";

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

/** URL du frontend (liens dans les emails) : APP_URL, sinon la première origine CORS. */
export function appUrl() {
  const raw =
    process.env.APP_URL ||
    (process.env.CORS_ORIGIN || "http://localhost:5173").split(",")[0];
  return raw.trim().replace(/\/+$/, "");
}

export function isMailConfigured() {
  return Boolean(process.env.SMTP_HOST);
}

// Pendant les tests automatisés, les emails sont gardés ici au lieu d'être envoyés
export const testOutbox = [];

export function getMailer() {
  const host = requireEnv("SMTP_HOST");
  const port = Number(requireEnv("SMTP_PORT"));
  const user = requireEnv("SMTP_USER");
  const pass = requireEnv("SMTP_PASS");

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // standard
    auth: { user, pass },
  });
}

export async function sendMail({ to, subject, text, html, attachments = [] }) {
  if (process.env.NODE_ENV === "test") {
    testOutbox.push({ to, subject, text, html, attachments });
    return { messageId: "test" };
  }

  const transporter = getMailer();
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;

  return transporter.sendMail({ from, to, subject, text, html, attachments });
}

export const sendExpenseEmail = sendMail;
