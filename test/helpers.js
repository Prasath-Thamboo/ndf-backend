// test/helpers.js
// Démarre l'API sur une base MongoDB en mémoire, dans un dossier temporaire
// (les justificatifs "local" sont écrits dans <cwd>/uploads).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, after, beforeEach } from "node:test";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server-core";

export const PASSWORD = "Passw0rd!test";

export const ctx = { app: null, api: null, tmpDir: null };

let mongod;

/** À appeler en haut de chaque fichier de test. */
export function setupTestApp() {
  before(async () => {
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = "test-secret-" + "x".repeat(40);
    delete process.env.STORAGE_DRIVER;
    delete process.env.SMTP_HOST;

    ctx.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ndf-test-"));
    process.chdir(ctx.tmpDir);

    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());

    // import après chdir : storage.service calcule le dossier uploads au chargement
    ctx.app = (await import("../app.js")).default;
    ctx.api = request(ctx.app);
  });

  beforeEach(async () => {
    await mongoose.connection.db.dropDatabase();
  });

  after(async () => {
    await mongoose.disconnect();
    await mongod?.stop();
    process.chdir(os.tmpdir());
    fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  });
}

let counter = 0;
const uniqueEmail = (prefix) => `${prefix}-${Date.now()}-${++counter}@test.fr`;

async function register(body) {
  const res = await ctx.api.post("/api/auth/register").send({ password: PASSWORD, ...body });
  if (res.status !== 201) throw new Error(`Inscription échouée (${res.status}) : ${res.text}`);
  return {
    token: res.body.token,
    id: res.body.user.id,
    email: res.body.user.email,
    company: res.body.company,
  };
}

export const auth = (token) => ({ Authorization: `Bearer ${token}` });

export const createSolo = (name = "Solo") => register({ name, email: uniqueEmail("solo") });

/**
 * Entreprise avec son créateur (le patron) et `employees` employés.
 * `manager` désigne aussi le patron, pour les tests écrits avant ce rôle.
 */
export async function createCompany(employees = 1) {
  const manager = await register({
    name: "Manager",
    email: uniqueEmail("manager"),
    accountType: "company",
    companyName: "ACME",
  });
  const staff = [];
  for (let i = 0; i < employees; i++) {
    staff.push(
      await register({
        name: `Employé ${i + 1}`,
        email: uniqueEmail("employee"),
        accountType: "company",
        inviteCode: manager.company.inviteCode,
      })
    );
  }
  return { owner: manager, manager, employees: staff, companyId: manager.company.id };
}

/** Marque l'adresse email confirmée (sans passer par le lien). */
export async function markEmailVerified(...users) {
  for (const u of users) {
    await mongoose.connection.db
      .collection("users")
      .updateOne({ _id: new mongoose.Types.ObjectId(u.id) }, { $set: { emailVerified: true } });
  }
}

/** Admin : le rôle ne s'obtient pas par l'API, on le pose en base. */
export async function createAdmin() {
  const admin = await register({ name: "Admin", email: uniqueEmail("admin") });
  await mongoose.connection.db
    .collection("users")
    .updateOne({ _id: new mongoose.Types.ObjectId(admin.id) }, { $set: { role: "admin" } });
  return admin;
}

/** Crée une note (avec un faux PDF en justificatif si receipt = true). */
export async function createExpense(token, { receipt = false, ...fields } = {}) {
  const req = ctx.api
    .post("/api/expenses")
    .set(auth(token))
    .field("title", fields.title || "Taxi")
    .field("amount", String(fields.amount ?? 12.5))
    .field("date", fields.date || "2026-11-20")
    .field("category", fields.category || "transport");
  if (fields.userId) req.field("userId", fields.userId);
  if (receipt) {
    req.attach("receipt", Buffer.from("%PDF-1.4\n%test\n"), {
      filename: "ticket.pdf",
      contentType: "application/pdf",
    });
  }
  const res = await req;
  if (res.status !== 201) throw new Error(`Création de note échouée (${res.status}) : ${res.text}`);
  return res.body;
}

/** Chemin absolu du justificatif local d'une note. */
export const receiptFile = (expense) => path.join(ctx.tmpDir, expense.receipt.path);

/** Le patron nomme `member` manager (même token : le rôle est relu en base). */
export async function promoteToManager(owner, member) {
  const res = await ctx.api
    .patch(`/api/company/employees/${member.id}`)
    .set(auth(owner.token))
    .send({ role: "manager" });
  if (res.status !== 200) throw new Error(`Promotion échouée (${res.status}) : ${res.text}`);
  return member;
}
