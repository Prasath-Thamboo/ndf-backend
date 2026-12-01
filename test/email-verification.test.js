// Confirmation de l'adresse email : lien envoyé à l'inscription, accès limité tant que non confirmée.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import User from "../models/user.model.js";
import { testOutbox } from "../services/mail.service.js";
import { setupTestApp, ctx, auth, createSolo, createCompany } from "./helpers.js";

setupTestApp();

const verify = (token) => ctx.api.post("/api/auth/verify-email").send({ token });
const resend = (user) => ctx.api.post("/api/auth/resend-verification").set(auth(user.token));
const me = (user) => ctx.api.get("/api/auth/me").set(auth(user.token));
const emailExport = (user) =>
  ctx.api.post("/api/expenses/email").set(auth(user.token)).send({ to: "compta@test.fr" });
const createNote = (user) =>
  ctx.api
    .post("/api/expenses")
    .set(auth(user.token))
    .field("title", "Taxi")
    .field("amount", "10")
    .field("date", "2026-11-20");

/** Jeton du dernier email de confirmation envoyé à cette adresse. */
function tokenFor(email) {
  const mail = [...testOutbox].reverse().find((m) => m.to === email && /verify-email/.test(m.text));
  assert.ok(mail, "aucun email de confirmation");
  return mail.text.match(/verify-email\?token=([a-f0-9]+)/)[1];
}

beforeEach(() => {
  testOutbox.length = 0;
});

describe("Confirmation de l'email", () => {
  it("l'inscription envoie un lien ; le compte est utilisable mais non confirmé", async () => {
    const user = await createSolo();
    assert.equal((await me(user)).body.emailVerified, false);

    const token = tokenFor(user.email);
    const db = await User.findById(user.id).select("+emailVerificationTokenHash");
    assert.ok(db.emailVerificationTokenHash);
    assert.notEqual(db.emailVerificationTokenHash, token, "jeton stocké haché");

    assert.equal((await createNote(user)).status, 201);
  });

  it("le lien confirme l'adresse, une seule fois", async () => {
    const user = await createSolo();
    const token = tokenFor(user.email);

    const ok = await verify(token);
    assert.equal(ok.status, 200);
    assert.equal((await me(user)).body.emailVerified, true);

    const again = await verify(token);
    assert.equal(again.status, 400);
    assert.equal(again.body.code, "VERIFY_TOKEN_INVALID");
  });

  it("refuse un lien expiré ou inconnu", async () => {
    const user = await createSolo();
    const token = tokenFor(user.email);
    await User.findByIdAndUpdate(user.id, {
      emailVerificationExpires: new Date(Date.now() - 1000),
    });
    assert.equal((await verify(token)).status, 400);
    assert.equal((await verify("abc")).status, 400);
    assert.equal((await verify("")).status, 400);
  });

  it("l'export par email est bloqué tant que l'adresse n'est pas confirmée", async () => {
    const user = await createSolo();
    await createNote(user);

    const blocked = await emailExport(user);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, "EMAIL_NOT_VERIFIED");

    await verify(tokenFor(user.email));
    assert.equal((await emailExport(user)).status, 200);
  });

  it("renvoi : nouveau lien (l'ancien ne marche plus), avec un délai entre deux envois", async () => {
    const user = await createSolo();
    const first = tokenFor(user.email);

    assert.equal((await resend(user)).status, 429);

    await User.findByIdAndUpdate(user.id, {
      emailVerificationSentAt: new Date(Date.now() - 120000),
    });
    assert.equal((await resend(user)).status, 200);
    const second = tokenFor(user.email);
    assert.notEqual(first, second);

    assert.equal((await verify(first)).status, 400);
    assert.equal((await verify(second)).status, 200);
    assert.equal((await resend(user)).status, 400, "déjà confirmée");
  });

  it("changer d'email demande une nouvelle confirmation", async () => {
    const user = await createSolo();
    await verify(tokenFor(user.email));

    const res = await ctx.api
      .patch("/api/auth/me")
      .set(auth(user.token))
      .send({ email: "nouvelle-adresse@test.fr" });
    assert.equal(res.status, 200);
    assert.equal(res.body.emailVerified, false);

    await verify(tokenFor("nouvelle-adresse@test.fr"));
    const same = await ctx.api
      .patch("/api/auth/me")
      .set(auth(user.token))
      .send({ email: "nouvelle-adresse@test.fr" });
    assert.equal(same.body.emailVerified, true, "même adresse : rien à reconfirmer");
  });

  it("les comptes créés avant la fonctionnalité sont considérés comme confirmés", async () => {
    const user = await createSolo();
    await User.collection.updateOne({ email: user.email }, { $unset: { emailVerified: "" } });
    assert.equal((await me(user)).body.emailVerified, true);
  });

  it("chaque type d'inscription reçoit un lien", async () => {
    const { owner, employees } = await createCompany(1);
    assert.ok(tokenFor(owner.email));
    assert.ok(tokenFor(employees[0].email));
  });
});
