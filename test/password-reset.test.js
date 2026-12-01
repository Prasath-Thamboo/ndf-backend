// Mot de passe oublié : demande du lien, réinitialisation, fermeture des sessions.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import User from "../models/user.model.js";
import { testOutbox } from "../services/mail.service.js";
import { setupTestApp, ctx, auth, PASSWORD, createSolo } from "./helpers.js";

setupTestApp();

const NEW_PASSWORD = "NouveauPass123";

const forgot = (email) => ctx.api.post("/api/auth/forgot-password").send({ email });
const reset = (token, password = NEW_PASSWORD) =>
  ctx.api.post("/api/auth/reset-password").send({ token, password });
const login = (email, password) => ctx.api.post("/api/auth/login").send({ email, password });

/** Demande un lien et renvoie le jeton extrait de l'email. */
async function requestToken(email) {
  const res = await forgot(email);
  assert.equal(res.status, 200);
  const mail = testOutbox.at(-1);
  assert.ok(mail, "aucun email envoyé");
  const match = mail.text.match(/reset-password\?token=([a-f0-9]+)/);
  assert.ok(match, "lien absent de l'email");
  return match[1];
}

beforeEach(() => {
  testOutbox.length = 0;
});

describe("Mot de passe oublié", () => {
  it("envoie un lien à l'utilisateur, sans stocker le jeton en clair", async () => {
    const user = await createSolo();
    testOutbox.length = 0; // email de confirmation de l'inscription
    const token = await requestToken(user.email.toUpperCase());

    assert.equal(testOutbox.length, 1);
    assert.equal(testOutbox[0].to, user.email);

    const db = await User.findById(user.id).select("+passwordResetTokenHash +passwordResetExpires");
    assert.ok(db.passwordResetTokenHash);
    assert.notEqual(db.passwordResetTokenHash, token);
    assert.ok(db.passwordResetExpires > new Date());
  });

  it("répond pareil pour un email inconnu, sans envoyer d'email", async () => {
    const user = await createSolo();
    const known = await forgot(user.email);
    testOutbox.length = 0;
    const unknown = await forgot("personne@test.fr");

    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.message, known.body.message);
    assert.equal(testOutbox.length, 0);
  });

  it("n'envoie rien pour un compte désactivé", async () => {
    const user = await createSolo();
    await User.findByIdAndUpdate(user.id, { isActive: false });
    testOutbox.length = 0;
    assert.equal((await forgot(user.email)).status, 200);
    assert.equal(testOutbox.length, 0);
  });

  it("exige une adresse email", async () => {
    assert.equal((await forgot("")).status, 400);
  });
});

describe("Réinitialisation", () => {
  it("remplace le mot de passe", async () => {
    const user = await createSolo();
    const token = await requestToken(user.email);

    const res = await reset(token);
    assert.equal(res.status, 200);
    assert.equal((await login(user.email, PASSWORD)).status, 400);
    assert.equal((await login(user.email, NEW_PASSWORD)).status, 200);
  });

  it("le lien ne sert qu'une fois", async () => {
    const user = await createSolo();
    const token = await requestToken(user.email);
    assert.equal((await reset(token)).status, 200);

    const again = await reset(token, "EncoreUnAutre123");
    assert.equal(again.status, 400);
    assert.equal(again.body.code, "RESET_TOKEN_INVALID");
  });

  it("refuse un lien expiré", async () => {
    const user = await createSolo();
    const token = await requestToken(user.email);
    await User.findByIdAndUpdate(user.id, { passwordResetExpires: new Date(Date.now() - 1000) });

    assert.equal((await reset(token)).status, 400);
    assert.equal((await login(user.email, PASSWORD)).status, 200);
  });

  it("refuse un jeton inconnu ou absent", async () => {
    await createSolo();
    assert.equal((await reset("a".repeat(64))).status, 400);
    assert.equal((await reset("")).status, 400);
  });

  it("refuse un mot de passe trop court sans consommer le lien", async () => {
    const user = await createSolo();
    const token = await requestToken(user.email);

    assert.equal((await reset(token, "court")).status, 400);
    assert.equal((await reset(token)).status, 200);
  });

  it("une nouvelle demande annule le lien précédent", async () => {
    const user = await createSolo();
    const first = await requestToken(user.email);
    const second = await requestToken(user.email);

    assert.equal((await reset(first)).status, 400);
    assert.equal((await reset(second)).status, 200);
  });

  it("ferme les sessions ouvertes avant la réinitialisation", async () => {
    const user = await createSolo();
    // le token de session doit être émis au moins une seconde avant (iat en secondes)
    await new Promise((r) => setTimeout(r, 1100));
    const token = await requestToken(user.email);
    assert.equal((await reset(token)).status, 200);

    assert.equal((await ctx.api.get("/api/auth/me").set(auth(user.token))).status, 401);

    const fresh = await login(user.email, NEW_PASSWORD);
    assert.equal((await ctx.api.get("/api/auth/me").set(auth(fresh.body.token))).status, 200);
  });
});
