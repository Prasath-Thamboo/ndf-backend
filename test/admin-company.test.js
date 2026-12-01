// Espace administration et gestion de l'entreprise par le manager.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
  promoteToManager,
} from "./helpers.js";

setupTestApp();

describe("Accès à l'administration", () => {
  const routes = [
    ["get", "/api/admin/stats"],
    ["get", "/api/admin/users"],
    ["get", "/api/admin/companies"],
    ["patch", `/api/admin/users/${new mongoose.Types.ObjectId()}`],
    ["delete", `/api/admin/users/${new mongoose.Types.ObjectId()}`],
  ];

  it("refusé sans jeton", async () => {
    for (const [method, url] of routes) {
      assert.equal((await ctx.api[method](url)).status, 401, `${method} ${url}`);
    }
  });

  it("refusé aux comptes solo, employés et managers", async () => {
    const solo = await createSolo();
    const { manager, employees } = await createCompany(1);
    for (const user of [solo, manager, employees[0]]) {
      for (const [method, url] of routes) {
        const res = await ctx.api[method](url).set(auth(user.token)).send({ isActive: false });
        assert.equal(res.status, 403, `${method} ${url}`);
      }
    }
  });

  it("autorisé à l'administrateur", async () => {
    const admin = await createAdmin();
    assert.equal((await ctx.api.get("/api/admin/users").set(auth(admin.token))).status, 200);
  });

  it("la liste des utilisateurs ne contient pas les mots de passe", async () => {
    const admin = await createAdmin();
    await createSolo();
    const res = await ctx.api.get("/api/admin/users").set(auth(admin.token));
    assert.ok(!res.text.includes("passwordHash"));
  });
});

describe("Actions de l'administrateur", () => {
  const patchUser = (token, id, body) =>
    ctx.api.patch(`/api/admin/users/${id}`).set(auth(token)).send(body);

  it("ne peut pas promouvoir quelqu'un administrateur", async () => {
    const admin = await createAdmin();
    const { employees } = await createCompany(1);
    assert.equal((await patchUser(admin.token, employees[0].id, { role: "admin" })).status, 400);
  });

  it("ne peut pas modifier son propre compte ni un autre admin", async () => {
    const admin = await createAdmin();
    const other = await createAdmin();
    assert.equal((await patchUser(admin.token, admin.id, { isActive: false })).status, 400);
    assert.equal((await patchUser(admin.token, other.id, { isActive: false })).status, 400);
    assert.equal((await ctx.api.delete(`/api/admin/users/${other.id}`).set(auth(admin.token))).status, 400);
  });

  it("ne peut pas rétrograder le seul manager d'une entreprise", async () => {
    const admin = await createAdmin();
    const { manager } = await createCompany(1);
    assert.equal((await patchUser(admin.token, manager.id, { role: "employee" })).status, 400);
  });

  it("une désactivation coupe l'accès immédiatement", async () => {
    const admin = await createAdmin();
    const user = await createSolo();
    assert.equal((await patchUser(admin.token, user.id, { isActive: false })).status, 200);
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(user.token))).status, 401);
  });

  it("une promotion en manager prend effet sans reconnexion", async () => {
    const admin = await createAdmin();
    const { employees } = await createCompany(2);
    const note = await createExpense(employees[1].token);
    await patchUser(admin.token, employees[0].id, { role: "manager" });
    const res = await ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(employees[0].token));
    assert.equal(res.status, 200);
  });

  it("supprimer un compte efface ses notes et justificatifs", async () => {
    const admin = await createAdmin();
    const user = await createSolo();
    const note = await createExpense(user.token, { receipt: true });
    const res = await ctx.api.delete(`/api/admin/users/${user.id}`).set(auth(admin.token));
    assert.equal(res.status, 200);
    assert.equal(res.body.expensesDeleted, 1);
    assert.ok(!fs.existsSync(receiptFile(note)));
  });

  it("refuse un identifiant mal formé", async () => {
    const admin = await createAdmin();
    assert.equal((await patchUser(admin.token, "pas-un-id", { isActive: false })).status, 400);
  });
});

describe("Gestion de l'entreprise par le manager", () => {
  const toggle = (token, id, isActive) =>
    ctx.api.patch(`/api/company/employees/${id}`).set(auth(token)).send({ isActive });

  it("le code d'invitation n'est visible que des managers", async () => {
    const { manager, employees } = await createCompany(1);
    const asManager = await ctx.api.get("/api/company/me").set(auth(manager.token));
    const asEmployee = await ctx.api.get("/api/company/me").set(auth(employees[0].token));
    assert.ok(asManager.body.inviteCode);
    assert.equal(asEmployee.body.inviteCode, null);
  });

  it("un employé ne peut ni lister les membres ni régénérer le code", async () => {
    const { employees } = await createCompany(1);
    const token = employees[0].token;
    assert.equal((await ctx.api.get("/api/company/employees").set(auth(token))).status, 403);
    assert.equal((await ctx.api.post("/api/company/invite/regenerate").set(auth(token))).status, 403);
  });

  it("le manager ne liste que les membres de son entreprise", async () => {
    const acme = await createCompany(1);
    await createCompany(2);
    const res = await ctx.api.get("/api/company/employees").set(auth(acme.manager.token));
    assert.equal(res.body.length, 2);
    assert.ok(!res.text.includes("passwordHash"));
  });

  it("le manager ne peut pas désactiver le membre d'une autre entreprise", async () => {
    const acme = await createCompany(0);
    const other = await createCompany(1);
    assert.equal((await toggle(acme.manager.token, other.employees[0].id, false)).status, 403);
  });

  it("un manager ne peut pas désactiver un autre manager, le patron si", async () => {
    const { owner, employees } = await createCompany(2);
    const [m1, m2] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);
    assert.equal((await toggle(m1.token, m2.id, false)).status, 400);
    assert.equal((await toggle(m1.token, owner.id, false)).status, 400);
    assert.equal((await toggle(owner.token, m2.id, false)).status, 200);
  });

  it("un employé désactivé perd l'accès et ne peut plus se connecter", async () => {
    const { manager, employees } = await createCompany(1);
    const emp = employees[0];
    assert.equal((await toggle(manager.token, emp.id, false)).status, 200);
    assert.equal((await ctx.api.get("/api/expenses").set(auth(emp.token))).status, 401);
    const login = await ctx.api.post("/api/auth/login").send({ email: emp.email, password: PASSWORD });
    assert.equal(login.status, 403);
  });

  it("un ancien code d'invitation ne fonctionne plus après régénération", async () => {
    const { manager } = await createCompany(0);
    const oldCode = manager.company.inviteCode;
    const res = await ctx.api.post("/api/company/invite/regenerate").set(auth(manager.token));
    assert.equal(res.status, 200);
    const join = await ctx.api.post("/api/auth/register").send({
      name: "Tard",
      email: "tard@test.fr",
      password: PASSWORD,
      accountType: "company",
      inviteCode: oldCode,
    });
    assert.equal(join.status, 400);
  });
});

describe("Scan IA", () => {
  it("refusé sans jeton", async () => {
    assert.equal((await ctx.api.post("/api/scan")).status, 401);
  });
});

describe("Patron et managers", () => {
  const setRole = (token, id, role) =>
    ctx.api.patch(`/api/company/employees/${id}`).set(auth(token)).send({ role });
  const me = (token) => ctx.api.get("/api/auth/me").set(auth(token));

  it("le créateur de l'entreprise est le patron, les invités sont employés", async () => {
    const { owner, employees } = await createCompany(1);
    assert.equal((await me(owner.token)).body.role, "owner");
    assert.equal((await me(employees[0].token)).body.role, "employee");
    assert.ok((await ctx.api.get("/api/company/me").set(auth(owner.token))).body.inviteCode);
  });

  it("le patron nomme un manager, qui obtient les droits aussitôt", async () => {
    const { owner, employees } = await createCompany(1);
    const res = await setRole(owner.token, employees[0].id, "manager");
    assert.equal(res.status, 200);
    assert.equal((await me(employees[0].token)).body.role, "manager");
    assert.equal(
      (await ctx.api.get("/api/company/employees").set(auth(employees[0].token))).status,
      200
    );
    const log = await mongoose.connection
      .collection("auditlogs")
      .findOne({ action: "company.member.role_changed" });
    assert.equal(log.metadata.after.role, "manager");
  });

  it("un manager ne nomme ni ne retire d'autres managers", async () => {
    const { owner, employees } = await createCompany(3);
    const [m1, m2, emp] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);
    assert.equal((await setRole(m1.token, emp.id, "manager")).status, 403);
    assert.equal((await setRole(m1.token, m2.id, "employee")).status, 403);
    assert.equal((await setRole(m1.token, m1.id, "owner")).status, 403);
  });

  it("un manager peut se retirer lui-même, le patron peut retirer un manager", async () => {
    const { owner, employees } = await createCompany(2);
    const [m1, m2] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);
    assert.equal((await setRole(m1.token, m1.id, "employee")).status, 200);
    assert.equal((await setRole(owner.token, m2.id, "employee")).status, 200);
    assert.equal((await me(m2.token)).body.role, "employee");
  });

  it("un employé ne peut pas changer de rôle", async () => {
    const { employees } = await createCompany(2);
    assert.equal((await setRole(employees[0].token, employees[1].id, "manager")).status, 403);
    assert.equal((await setRole(employees[0].token, employees[0].id, "manager")).status, 403);
  });

  it("refuse de nommer un employé désactivé ou d'une autre entreprise, ou un rôle inconnu", async () => {
    const acme = await createCompany(1);
    const other = await createCompany(1);
    await ctx.api
      .patch(`/api/company/employees/${acme.employees[0].id}`)
      .set(auth(acme.owner.token))
      .send({ isActive: false });
    assert.equal((await setRole(acme.owner.token, acme.employees[0].id, "manager")).status, 400);
    assert.equal((await setRole(acme.owner.token, other.employees[0].id, "manager")).status, 403);
    assert.equal((await setRole(acme.owner.token, other.employees[0].id, "admin")).status, 400);
  });

  it("passation : le patron transmet son rôle, puis peut supprimer son compte", async () => {
    const { owner, employees } = await createCompany(1);

    const blocked = await ctx.api
      .delete("/api/auth/me")
      .set(auth(owner.token))
      .send({ password: PASSWORD });
    assert.equal(blocked.body.code, "OWNER_TRANSFER_REQUIRED");

    assert.equal((await setRole(owner.token, employees[0].id, "owner")).status, 200);
    assert.equal((await me(employees[0].token)).body.role, "owner");
    assert.equal((await me(owner.token)).body.role, "manager");

    const del = await ctx.api
      .delete("/api/auth/me")
      .set(auth(owner.token))
      .send({ password: PASSWORD });
    assert.equal(del.status, 200);
  });

  it("l'admin du site peut désigner un nouveau patron, l'ancien devient manager", async () => {
    const admin = await createAdmin();
    const { owner, employees } = await createCompany(1);
    const res = await ctx.api
      .patch(`/api/admin/users/${employees[0].id}`)
      .set(auth(admin.token))
      .send({ role: "owner" });
    assert.equal(res.status, 200);
    assert.equal((await me(owner.token)).body.role, "manager");

    // on ne retire pas le rôle du patron sans en nommer un autre
    const demote = await ctx.api
      .patch(`/api/admin/users/${employees[0].id}`)
      .set(auth(admin.token))
      .send({ role: "manager" });
    assert.equal(demote.status, 400);
  });
});

describe("Migration : patron des entreprises existantes", () => {
  const me = (token) => ctx.api.get("/api/auth/me").set(auth(token));

  it("désigne le créateur comme patron, une seule fois", async () => {
    const { ensureCompanyOwners } = await import("../services/migrations.js");
    const { owner, employees } = await createCompany(1);
    const users = mongoose.connection.collection("users");
    // situation d'avant : le créateur était simple manager
    await users.updateOne({ _id: new mongoose.Types.ObjectId(owner.id) }, { $set: { role: "manager" } });

    assert.equal(await ensureCompanyOwners(), 1);
    assert.equal((await me(owner.token)).body.role, "owner");
    assert.equal((await me(employees[0].token)).body.role, "employee");
    assert.equal(await ensureCompanyOwners(), 0);
  });
});
