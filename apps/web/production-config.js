function validateProductionConfig(env) {
  if (env.NODE_ENV !== "production") return;

  if (!env.SECRET || env.SECRET.length < 32)
    throw new Error("SECRET must be at least 32 characters in production.");

  let appUrl;
  try {
    appUrl = new URL(env.APP_URL);
  } catch {
    throw new Error("APP_URL must be a valid HTTPS URL in production.");
  }
  if (
    appUrl.protocol !== "https:" ||
    !appUrl.hostname ||
    appUrl.username ||
    appUrl.password ||
    !["", "/"].includes(appUrl.pathname) ||
    appUrl.search ||
    appUrl.hash
  )
    throw new Error("APP_URL must be a valid HTTPS origin in production.");

  let databaseUrl;
  try {
    databaseUrl = new URL(env.DATABASE_URL);
  } catch {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL in production.");
  }
  if (
    !["postgres:", "postgresql:"].includes(databaseUrl.protocol) ||
    databaseUrl.searchParams.get("sslmode") !== "verify-full"
  )
    throw new Error("DATABASE_URL must use PostgreSQL with sslmode=verify-full.");

  for (const setting of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"]) {
    if (!env[setting]) throw new Error(`${setting} must be set in production.`);
  }
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("SMTP_PORT must be a valid port number.");
}

module.exports = { validateProductionConfig };
