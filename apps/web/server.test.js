const test = require("node:test");
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const request = require("supertest");
const { createApp } = require("./server");

test("a new development database requires explicitly configured admin credentials", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    query: (sql, params) => params ? db.query(sql, params) : db.exec(sql),
  };
  const env = {};
  const { app, initialize } = createApp({ pool, env });

  await assert.rejects(() => initialize(), /ADMIN_EMAIL and a strong ADMIN_PASSWORD/);
  assert.equal(Number((await db.query("SELECT COUNT(*) AS count FROM users")).rows[0].count), 0);

  env.ADMIN_EMAIL = "admin@example.test";
  env.ADMIN_PASSWORD = "UniqueExample123";
  await initialize();
  await request(app).post("/api/login").send({
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
  }).expect(200);
});

test("PostgreSQL storefront, verified guest claims and account recovery", async (t) => {
  const db = new PGlite();
  const pool = {
    query: (sql, params) => params ? db.query(sql, params) : db.exec(sql),
    connect: async () => ({
      query: (sql, params) => db.query(sql, params),
      release() {},
    }),
  };
  const emails = [];
  let rejectEmail = false;
  const env = {
    NODE_ENV: "production",
    SECRET: "test-secret-that-is-long-enough-for-production",
    APP_URL: "https://eldavise.ca",
    ADMIN_EMAIL: "admin@example.test",
    ADMIN_PASSWORD: "ExamplePassword123",
    DATABASE_URL: "postgresql://test:test@db.example.test/app?sslmode=verify-full",
    SMTP_HOST: "smtp.example.test",
    SMTP_USER: "test",
    SMTP_PASS: "test",
    SMTP_FROM: "test@example.test",
  };
  const { app, initialize } = createApp({
    pool,
    env,
    mailer: {
      sendMail: async (message) => {
        if (rejectEmail) throw new Error("SMTP unavailable");
        emails.push(message);
      },
    },
  });
  t.after(() => db.close());
  const emptyDb = new PGlite();
  try {
    const emptyPool = {
      query: (sql, params) => params ? emptyDb.query(sql, params) : emptyDb.exec(sql),
    };
    const emptyApp = createApp({ pool: emptyPool, env: { ...env, ADMIN_PASSWORD: "" } });
    await assert.rejects(() => emptyApp.initialize(), /ADMIN_EMAIL and a strong ADMIN_PASSWORD/);
    assert.equal(Number((await emptyDb.query("SELECT COUNT(*) AS count FROM users")).rows[0].count), 0);
  } finally {
    await emptyDb.close();
  }
  await initialize();
  await initialize();

  const catalog = await request(app).get("/api/catalog").expect(200);
  assert.equal(catalog.body.services.length, 3);
  assert.equal(catalog.body.products.length, 8);
  assert.equal(catalog.body.products[0].imageUrl, "");
  const admin = await request(app).post("/api/login").send({
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
  }).expect(200);
  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const register = async (email) => (await request(app).post("/api/register").send({
    name: "Test Customer",
    email,
    password: "ExamplePassword1",
  }).expect(200)).body.token;
  const booking = {
    items: [{ type: "service", id: "s1", qty: 1 }],
    customerName: "Guest Customer",
    customerEmail: "guest@example.test",
    phone: "4165550123",
    address: "123 Example Street",
    date: "2026-12-30",
  };
  const guest = await request(app).post("/api/orders").send(booking).expect(200);
  assert.equal(guest.body.guest, true);
  const accountToken = await register(booking.customerEmail);
  const otherToken = await register("other@example.test");
  assert.deepEqual((await request(app).get("/api/orders").set(auth(accountToken)).expect(200)).body, []);

  await request(app).post("/api/guest-claims").set(auth(accountToken)).send({}).expect(200);
  const link = emails.at(-1).text.match(/https:\/\/\S+/)[0];
  const claimToken = new URLSearchParams(new URL(link).hash.slice(1)).get("claim");
  assert.ok(claimToken);
  await request(app).post("/api/guest-claims").set(auth(accountToken)).send({}).expect(429);
  await request(app).post("/api/guest-claims/confirm").send({ token: claimToken }).expect(401);
  await request(app).post("/api/guest-claims/confirm").set(auth(otherToken)).send({ token: claimToken }).expect(400);
  await request(app).post("/api/guest-claims/confirm").set(auth(accountToken)).send({ token: claimToken }).expect(200);
  await request(app).post("/api/guest-claims/confirm").set(auth(accountToken)).send({ token: claimToken }).expect(400);
  const claimed = await request(app).get("/api/orders").set(auth(accountToken)).expect(200);
  assert.equal(claimed.body[0].id, guest.body.id);
  assert.equal(claimed.body[0].lines[0].id, "s1");
  await request(app).post("/api/guest-claims").set(auth(otherToken)).send({}).expect(200);
  const expiredClaim = new URLSearchParams(new URL(emails.at(-1).text.match(/https:\/\/\S+/)[0]).hash.slice(1)).get("claim");
  await db.query("UPDATE guestclaimtokens SET expiresat = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE userid = (SELECT id FROM users WHERE email = $1)", ["other@example.test"]);
  await request(app).post("/api/guest-claims/confirm").set(auth(otherToken)).send({ token: expiredClaim }).expect(400);
  await db.query("DELETE FROM guestclaimtokens WHERE userid = (SELECT id FROM users WHERE email = $1)", ["other@example.test"]);
  rejectEmail = true;
  await request(app).post("/api/guest-claims").set(auth(otherToken)).send({}).expect(500);
  rejectEmail = false;
  await request(app).post("/api/guest-claims").set(auth(otherToken)).send({}).expect(200);

  await request(app).post("/api/forgot-password").send({ email: booking.customerEmail }).expect(200);
  const resetLink = emails.at(-1).text.match(/https:\/\/\S+/)[0];
  const resetToken = new URL(resetLink).searchParams.get("reset");
  await request(app).post("/api/reset-password").send({ token: resetToken, password: "NewPassword123" }).expect(200);
  await request(app).post("/api/reset-password").send({ token: resetToken, password: "NewPassword123" }).expect(400);
  await request(app).get("/api/orders").set(auth(accountToken)).expect(401);
  const recovered = await request(app).post("/api/login").send({
    email: booking.customerEmail,
    password: "NewPassword123",
  }).expect(200);
  assert.equal((await request(app).get("/api/orders").set(auth(recovered.body.token)).expect(200)).body.length, 1);

  const product = catalog.body.products[0];
  const stock = Number(product.stock);
  await request(app).post("/api/orders").set(auth(otherToken)).send({
    items: [
      { type: "product", id: product.id, qty: stock },
      { type: "product", id: product.id, qty: 1 },
    ],
  }).expect(409);
  assert.equal(Number((await request(app).get("/api/catalog").expect(200)).body.products[0].stock), stock);
  assert.deepEqual((await request(app).get("/api/orders").set(auth(otherToken)).expect(200)).body, []);
  await request(app).post("/api/orders").set(auth(otherToken)).send({
    items: [{ type: "product", id: product.id, qty: 1 }],
  }).expect(200);
  const notifications = await request(app).get("/api/notifications").set(auth(otherToken)).expect(200);
  assert.equal(notifications.body[0].isRead, 0);
  await request(app).patch(`/api/notifications/${notifications.body[0].id}/read`).set(auth(otherToken)).expect(200);
  const summary = await request(app).get("/api/admin/summary").set(auth(admin.body.token)).expect(200);
  assert.equal(summary.body.orders, 2);
  const users = await request(app).get("/api/admin/users").set(auth(admin.body.token)).expect(200);
  assert.equal(users.body.find((user) => user.email === booking.customerEmail).customerType, "Account");
  await request(app).patch(`/api/orders/${guest.body.id}`).set(auth(admin.body.token)).send({ status: "Confirmed" }).expect(200);
  const orderNotifications = await request(app).get("/api/notifications").set(auth(recovered.body.token)).expect(200);
  assert.match(orderNotifications.body[0].message, /Confirmed/);

  let limited = false;
  for (let i = 0; i < 11; i++) {
    const attempt = await request(app).post("/api/login").send({
      email: "other@example.test",
      password: "wrong",
    });
    if (attempt.status === 429) {
      limited = true;
      break;
    }
    assert.equal(attempt.status, 401);
  }
  assert.equal(limited, true);
});
