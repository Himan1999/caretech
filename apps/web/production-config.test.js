const test = require("node:test");
const assert = require("node:assert/strict");
const { validateProductionConfig } = require("./production-config");

test("development does not require production settings", () => {
  assert.doesNotThrow(() => validateProductionConfig({}));
});

test("production rejects missing or weak secrets", () => {
  assert.throws(
    () => validateProductionConfig({ NODE_ENV: "production" }),
    /SECRET/,
  );
  assert.throws(
    () =>
      validateProductionConfig({
        NODE_ENV: "production",
        SECRET: "change-me-before-going-live",
      }),
    /SECRET/,
  );
});

test("production requires an HTTPS public URL", () => {
  const env = {
    NODE_ENV: "production",
    SECRET: "x".repeat(32),
    DATABASE_URL: "postgresql://test:test@db.example.test/app?sslmode=verify-full",
    SMTP_HOST: "smtp.example.test",
    SMTP_USER: "test",
    SMTP_PASS: "test",
    SMTP_FROM: "test@example.test",
  };
  assert.throws(() => validateProductionConfig(env), /APP_URL/);
  assert.throws(
    () => validateProductionConfig({ ...env, APP_URL: "http://eldavise.ca" }),
    /APP_URL/,
  );
  assert.doesNotThrow(() =>
    validateProductionConfig({ ...env, APP_URL: "https://eldavise.ca" }),
  );
  assert.throws(
    () => validateProductionConfig({ ...env, APP_URL: "https://eldavise.ca/?x=1" }),
    /APP_URL/,
  );
  assert.throws(
    () => validateProductionConfig({ ...env, APP_URL: "https://eldavise.ca", DATABASE_URL: "postgresql://localhost/app" }),
    /DATABASE_URL/,
  );
  assert.throws(
    () => validateProductionConfig({ ...env, APP_URL: "https://eldavise.ca", SMTP_HOST: "" }),
    /SMTP_HOST/,
  );
});
