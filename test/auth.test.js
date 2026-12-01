// Authentification, profil, mot de passe et suppression de son compte.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import {
  setupTestApp,
  ctx,
  auth,
  PASSWORD,
  createSolo,
  createCompany,
  createAdmin,
  createExpense,
  receiptFile,
} from "./helpers.js";

setupTestApp();

const login = (email, password = PASSWORD) =>
  ctx.api.post("/api/auth/login").send({ email, password });

describe("Inscription et connexion", () => {
  it("refuse un email déjà utilisé", async () => {
    const user = await createSolo();
    const res = await ctx.api
      .post("/api/auth/register")
      .send({ name: "Bis", email: user.email.toUpperCase(), password: PASSWORD });
    assert.equal(res.status, 400);
  });

  it("refuse un mot de passe de moins de 8 caractères", async () => {
    const res = await ctx.api
      .post("/api/auth/register")
      .send({ name: "Court", email: "court@test.fr", password: "1234567" });
    assert.equal(res.status, 400);
  });

  it("refuse un code d'invitation invalide", async () => {
    const res = await ctx.api.post("/api/auth/register").send({
      name: "X",
      email: "x@test.fr",
      password: PASSWORD,
      accountType: "company",
      inviteCode: "ZZZZZZ",
    });
    assert.equal(res.status, 400);
  });

  it("un employé qui rejoint une entreprise n'est jamais manager", async () => {
    const { employees } = await createCompany(1);
    const me = await ctx.api.get("/api/auth/me").set(auth(employees[0].token));
    assert.equal(me.body.role, "employee");
  });

  it("ne permet pas de s'inscrire comme admin", async () => {
    const res = await ctx.api
      .post("/api/auth/register")
      .send({ name: "Pirate", email: "p@test.fr", password: PASSWORD, role: "admin" });
    assert.equal(res.status, 201);
    assert.notEqual(res.body.user.role, "admin");
  });

  it("connecte avec le bon mot de passe et refuse un mauvais", async () => {
    const user = await createSolo();
    assert.equal((await login(user.email)).status, 200);
    const bad = await login(user.email, "mauvais");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.token, undefined);
  });

  it("donne la même réponse pour un email inconnu et un mauvais mot de passe", async () => {
    const user = await createSolo();
    const unknown = await login("inconnu@test.fr");
    const wrong = await login(user.email, "mauvais");
    assert.equal(unknown.status, wrong.status);
    assert.equal(unknown.body.message, wrong.body.message);
  });

  it("refuse la connexion d'un compte désactivé", async () => {
    const user = await createSolo();
    await mongoose.connection.db
      .collection("users")
      .updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, { $set: { isActive: false } });
    assert.equal((await login(user.email)).status, 403);
  });
});

describe("Protection des routes par jeton", () => {
  it("refuse sans jeton", async () => {
    assert.equal((await ctx.api.get("/api/auth/me")).status, 401);
  });

  it("refuse un jeton signé avec un autre secret", async () => {
    const user = await createSolo();
    const forged = jwt.sign({ id: user.id, role: "admin" }, "autre-secret");
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(forged))).status, 401);
  });

  it("ignore le rôle écrit dans le jeton : il est relu en base", async () => {
    const user = await createSolo();
    const forged = jwt.sign({ id: user.id, role: "admin" }, process.env.JWT_SECRET);
    assert.equal((await ctx.api.get("/api/admin/stats").set(auth(forged))).status, 403);
  });

  it("coupe l'accès d'un compte désactivé même avec un jeton valide", async () => {
    const user = await createSolo();
    await mongoose.connection.db
      .collection("users")
      .updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, { $set: { isActive: false } });
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(user.token))).status, 401);
  });

  it("ne renvoie jamais le hash du mot de passe", async () => {
    const user = await createSolo();
    const me = await ctx.api.get("/api/auth/me").set(auth(user.token));
    assert.equal(me.status, 200);
    assert.equal(me.body.passwordHash, undefined);
  });
});

describe("Changement de mot de passe", () => {
  it("refuse si le mot de passe actuel est faux", async () => {
    const user = await createSolo();
    const res = await ctx.api
      .post("/api/auth/change-password")
      .set(auth(user.token))
      .send({ currentPassword: "mauvais", newPassword: "NouveauPass123" });
    assert.equal(res.status, 403);
  });

  it("refuse un nouveau mot de passe trop court", async () => {
    const user = await createSolo();
    const res = await ctx.api
      .post("/api/auth/change-password")
      .set(auth(user.token))
      .send({ currentPassword: PASSWORD, newPassword: "court" });
    assert.equal(res.status, 400);
  });

  it("remplace l'ancien mot de passe", async () => {
    const user = await createSolo();
    const res = await ctx.api
      .post("/api/auth/change-password")
      .set(auth(user.token))
      .send({ currentPassword: PASSWORD, newPassword: "NouveauPass123" });
    assert.equal(res.status, 200);
    assert.equal((await login(user.email)).status, 400);
    assert.equal((await login(user.email, "NouveauPass123")).status, 200);
  });
});

describe("Suppression de son compte (DELETE /api/auth/me)", () => {
  const deleteMe = (token, password) =>
    ctx.api.delete("/api/auth/me").set(auth(token)).send(password === undefined ? {} : { password });

  it("exige le mot de passe", async () => {
    const user = await createSolo();
    assert.equal((await deleteMe(user.token)).status, 400);
    assert.equal((await deleteMe(user.token, "mauvais")).status, 403);
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(user.token))).status, 200);
  });

  it("efface le compte, ses notes et ses justificatifs", async () => {
    const user = await createSolo();
    const expense = await createExpense(user.token, { receipt: true });
    const file = receiptFile(expense);
    assert.ok(fs.existsSync(file));

    const res = await deleteMe(user.token, PASSWORD);
    assert.equal(res.status, 200);
    assert.equal(res.body.expensesDeleted, 1);

    assert.ok(!fs.existsSync(file), "le justificatif doit être supprimé du disque");
    assert.equal(await mongoose.connection.db.collection("expenses").countDocuments(), 0);
    assert.equal((await login(user.email)).status, 400);
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(user.token))).status, 401);
  });

  it("ne garde ni nom ni email dans le journal d'audit", async () => {
    const user = await createSolo("Jean Dupont");
    await deleteMe(user.token, PASSWORD);
    const log = await mongoose.connection.db
      .collection("auditlogs")
      .findOne({ action: "user.self.deleted" });
    assert.ok(log);
    const dump = JSON.stringify(log);
    assert.ok(!dump.includes(user.email));
    assert.ok(!dump.includes("Jean Dupont"));
  });

  it("bloque le patron d'une entreprise qui a encore des membres", async () => {
    const { owner } = await createCompany(1);
    const res = await deleteMe(owner.token, PASSWORD);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "OWNER_TRANSFER_REQUIRED");
  });

  it("supprime l'entreprise avec son dernier membre", async () => {
    const { manager, employees } = await createCompany(1);
    assert.equal((await deleteMe(employees[0].token, PASSWORD)).body.companyDeleted, false);
    const res = await deleteMe(manager.token, PASSWORD);
    assert.equal(res.status, 200);
    assert.equal(res.body.companyDeleted, true);
    assert.equal(await mongoose.connection.db.collection("companies").countDocuments(), 0);
  });

  it("refuse la suppression d'un compte administrateur", async () => {
    const admin = await createAdmin();
    assert.equal((await deleteMe(admin.token, PASSWORD)).status, 400);
  });

  it("ne touche pas aux données des autres utilisateurs", async () => {
    const a = await createSolo();
    const b = await createSolo();
    const other = await createExpense(b.token, { receipt: true });
    await deleteMe(a.token, PASSWORD);
    assert.ok(fs.existsSync(receiptFile(other)));
    assert.equal((await ctx.api.get(`/api/expenses/${other._id}`).set(auth(b.token))).status, 200);
  });
});
