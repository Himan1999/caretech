const express = require("express");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { Pool, types } = require("pg");
const nodemailer = require("nodemailer");
const { rateLimit } = require("express-rate-limit");
const { validateProductionConfig } = require("./production-config");

function createApp({ pool, mailer, env = process.env }) {
  validateProductionConfig(env);
  const app = express();
  if (env.NODE_ENV === "production") app.set("trust proxy", 1);
  const PORT = env.PORT || 3000;
  const SECRET = env.SECRET || "change-me-before-going-live";
  const APP_URL = (env.APP_URL || `http://localhost:${PORT}`).replace(
    /\/$/,
    "",
  );
  const resetMailer = mailer || (env.SMTP_HOST
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT || 587),
        secure: env.SMTP_SECURE === "true",
        requireTLS: env.NODE_ENV === "production" && env.SMTP_SECURE !== "true",
        auth: env.SMTP_USER
          ? { user: env.SMTP_USER, pass: env.SMTP_PASS }
          : undefined,
      })
    : null);
  app.use(express.json());
  app.use((req, res, next) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use(express.static(path.join(__dirname, "public")));

  const hash = (password, salt = crypto.randomBytes(8).toString("hex")) =>
    salt + ":" + crypto.scryptSync(password, salt, 32).toString("hex");
  const verify = (password, stored) =>
    hash(password, stored.split(":")[0]) === stored;
  const normalizeEmail = (value) =>
    String(value || "")
      .trim()
      .toLowerCase();
  const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const normalizeCanadianPhone = (value) => {
    let digits = String(value || "").replace(/\D/g, "");
    if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? `+1${digits}` : "";
  };
  const validPassword = (password) =>
    typeof password === "string" &&
    password.length >= 8 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /\d/.test(password);
  const hashResetToken = (token) =>
    crypto.createHash("sha256").update(token).digest("hex");
  const escapeHtml = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (character) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
          character
        ],
    );
  const mac = (body) =>
    crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  const sign = (user) => {
    const body = Buffer.from(
      JSON.stringify({ id: user.id, version: user.authversion || 0, exp: Date.now() + 6048e5 }),
    ).toString("base64url");
    return body + "." + mac(body);
  };
  const pub = (user) => ({
    name: user.name,
    email: user.email,
    phone: user.phone || "",
    role: user.role,
  });
  const execute = (text, inputs = {}, connection = pool) => {
    const names = [];
    const statement = text.replace(/@([A-Za-z][A-Za-z0-9_]*)/g, (_, name) => {
      if (!Object.hasOwn(inputs, name)) throw new Error(`Missing SQL parameter: ${name}`);
      let index = names.indexOf(name);
      if (index < 0) index = names.push(name) - 1;
      return `$${index + 1}`;
    });
    return connection.query(statement, names.map((name) => inputs[name]));
  };
  const query = async (text, inputs = {}, connection = pool) =>
    (await execute(text, inputs, connection)).rows;
  const transaction = async (operation) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const admin = (req, res, next) =>
    req.user.role === "admin"
      ? next()
      : res.status(403).json({ error: "Admins only" });
  const asyncRoute = (handler) => (req, res, next) =>
    Promise.resolve(handler(req, res, next)).catch(next);
  const route = (method, path, ...handlers) =>
    app[method](path, ...handlers.map(asyncRoute));
  const loginLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many account requests. Please try again later." },
  });
  const emailLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many email requests. Please try again later." },
  });

  async function attachGuestOrdersToUser(user, connection) {
    await execute(
      "UPDATE Orders SET UserId = @userId WHERE UserId IS NULL AND LOWER(CustomerEmail) = @email",
      { userId: user.id, email: normalizeEmail(user.email) },
      connection,
    );
    if (!user.phone) {
      const guestPhone = (
        await query(
          "SELECT ContactPhone AS phone FROM Orders WHERE UserId = @userId AND ContactPhone IS NOT NULL ORDER BY CreatedAt DESC LIMIT 1",
          { userId: user.id },
          connection,
        )
      )[0]?.phone;
      if (guestPhone) {
        user.phone = normalizeCanadianPhone(guestPhone) || guestPhone;
        await execute(
          "UPDATE Users SET Phone = @phone WHERE Id = @userId AND (Phone IS NULL OR Phone = '')",
          { phone: user.phone, userId: user.id },
          connection,
        );
      }
    }
  }

  async function authenticate(req, res, next, optional) {
    if (!req.headers.authorization && optional) return next();
    let token;
    try {
      const match = /^Bearer ([^.]+)\.([^.]+)$/.exec(req.headers.authorization || "");
      if (!match || mac(match[1]) !== match[2]) throw new Error("invalid token");
      token = JSON.parse(Buffer.from(match[1], "base64url"));
      if (!token.id || !Number.isInteger(token.version) || !Number.isFinite(token.exp) || token.exp <= Date.now())
        throw new Error("expired token");
    } catch {
      return res.status(401).json({ error: "Please log in" });
    }
    req.user = (
      await query(
        "SELECT Id AS id, Name AS name, Email AS email, Phone AS phone, Role AS role, AuthVersion AS authversion FROM Users WHERE Id = @id",
        { id: token.id },
      )
    )[0];
    if (!req.user || req.user.authversion !== token.version)
      return res.status(401).json({ error: "Please log in" });
    next();
  }

  const optionalAuth = (req, res, next) => authenticate(req, res, next, true);
  const auth = (req, res, next) => authenticate(req, res, next, false);

  async function seed() {
    const seedPath = path.join(__dirname, "data.json");
    const old = fs.existsSync(seedPath)
      ? JSON.parse(fs.readFileSync(seedPath, "utf8"))
      : null;
    if (Number((await query("SELECT COUNT(*) AS count FROM Users"))[0].count) === 0) {
      let users;
      if (env.NODE_ENV === "production") {
        const email = normalizeEmail(env.ADMIN_EMAIL);
        const password = env.ADMIN_PASSWORD;
        if (!validEmail(email) || !validPassword(password) || password.length < 12)
          throw new Error(
            "Set ADMIN_EMAIL and a strong ADMIN_PASSWORD of at least 12 characters to create the first administrator.",
          );
        users = [
          {
            id: crypto.randomUUID(),
            name: "Eldavise Admin",
            email,
            pass: hash(password),
            role: "admin",
          },
        ];
      } else {
        users = old?.users?.length
          ? old.users
          : [
            {
              id: "admin",
              name: "Eldavise Admin",
              email: "admin@eldavise.local",
              pass: hash("admin123"),
              role: "admin",
            },
          ];
      }
      for (const user of users)
        await execute(
          "INSERT INTO Users (Id, Name, Email, PasswordHash, Role) VALUES (@id, @name, @email, @pass, @role)",
          {
            id: user.id,
            name: user.name,
            email: user.email,
            pass: user.pass,
            role: user.role,
          },
        );
    }
    if (Number((await query("SELECT COUNT(*) AS count FROM Services"))[0].count) === 0) {
      const services = old?.services || [
        {
          id: "s1",
          name: "Printer installation",
          desc: "Unboxing, setup, driver install, Wi-Fi and test print.",
          price: 59,
        },
        {
          id: "s2",
          name: "Laptop setup",
          desc: "Windows/macOS setup, updates, accounts, essential software.",
          price: 79,
        },
        {
          id: "s3",
          name: "Phone setup and data transfer",
          desc: "New phone configuration and moving your data across.",
          price: 49,
        },
      ];
      for (const service of services)
        await execute(
          "INSERT INTO Services (Id, Name, Description, Price) VALUES (@id, @name, @description, @price)",
          {
            id: service.id,
            name: service.name,
            description: service.desc,
            price: service.price,
          },
        );
    }
    if (Number((await query("SELECT COUNT(*) AS count FROM Products"))[0].count) === 0)
      for (const product of old?.products || [])
        await execute(
          "INSERT INTO Products (Id, Name, Category, Description, Price, Stock) VALUES (@id, @name, @category, @description, @price, @stock)",
          {
            id: product.id,
            name: product.name,
            category: product.category,
            description: product.desc,
            price: product.price,
            stock: product.stock,
          },
        );
  }

  route("get", "/api/catalog", async (req, res) =>
    res.json({
      services: await query(
        'SELECT Id AS id, Name AS name, Description AS "desc", Price AS price FROM Services WHERE IsActive = 1',
      ),
      products: await query(
        'SELECT Id AS id, Name AS name, Category AS category, Description AS "desc", Price AS price, Stock AS stock, Brand AS brand, Variant AS variant, Compatibility AS compatibility, Size AS size, ImageUrl AS "imageUrl" FROM Products WHERE IsActive = 1',
      ),
    }),
  );

  route("get", "/api/account-status", async (req, res) => {
    const email = normalizeEmail(req.query.email);
    if (!validEmail(email)) return res.json({ valid: false, exists: false });
    const user = (
      await query("SELECT Id FROM Users WHERE Email = @email LIMIT 1", {
        email,
      })
    )[0];
    res.json({ valid: true, exists: Boolean(user) });
  });

  route("post", "/api/register", loginLimit, async (req, res) => {
    const { name, password } = req.body,
      normalized = normalizeEmail(req.body.email);
    if (!name || !normalized || !password)
      return res
        .status(400)
        .json({ error: "Name, email and password are required" });
    if (!validEmail(normalized))
      return res.status(400).json({ error: "Enter a valid email address" });
    if (!validPassword(password))
      return res
        .status(400)
        .json({
          error:
            "Password must be 8+ characters with uppercase, lowercase, and a number",
        });
    if (
      (
        await query("SELECT 1 FROM Users WHERE Email = @email", {
          email: normalized,
        })
      ).length
    )
      return res.status(400).json({ error: "That email is already registered" });
    const user = {
      id: crypto.randomUUID(),
      name,
      email: normalized,
      pass: hash(password),
      role: "customer",
    };
    await execute(
      "INSERT INTO Users (Id, Name, Email, PasswordHash, Role) VALUES (@id, @name, @email, @pass, @role)",
      {
        id: user.id,
        name: user.name,
        email: user.email,
        pass: user.pass,
        role: user.role,
      },
    );
    res.json({ token: sign(user), user: pub(user) });
  });

  route("post", "/api/login", loginLimit, async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!validEmail(email))
      return res.status(400).json({ error: "Enter a valid email address" });
    const user = (
      await query(
        "SELECT Id AS id, Name AS name, Email AS email, Phone AS phone, PasswordHash AS pass, Role AS role, AuthVersion AS authversion FROM Users WHERE Email = @email",
        { email },
      )
    )[0];
    if (!user || !verify(req.body.password || "", user.pass))
      return res.status(401).json({ error: "Wrong email or password" });
    res.json({ token: sign(user), user: pub(user) });
  });

  route("post", "/api/guest-claims", auth, emailLimit, async (req, res) => {
    if (!resetMailer)
      return res.status(503).json({ error: "Email is not configured. Please contact Eldavise." });
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashResetToken(token);
    const created = await query(
      `INSERT INTO guestclaimtokens (tokenhash, userid, expiresat)
       VALUES (@tokenHash, @userId, @expiresAt)
       ON CONFLICT (userid) DO UPDATE
       SET tokenhash = EXCLUDED.tokenhash, expiresat = EXCLUDED.expiresat,
           createdat = CURRENT_TIMESTAMP, usedat = NULL
       WHERE guestclaimtokens.createdat < CURRENT_TIMESTAMP - INTERVAL '1 minute'
       RETURNING userid`,
      { tokenHash, userId: req.user.id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    );
    if (!created.length)
      return res.status(429).json({ error: "Please wait a minute before requesting another verification email." });
    const claimUrl = `${APP_URL}/#claim=${token}`;
    try {
      await resetMailer.sendMail({
        from: env.SMTP_FROM || env.SMTP_USER,
        to: req.user.email,
        subject: "Verify your email to track Eldavise appointments",
        text: `To connect guest appointments to your Eldavise account, open ${claimUrl} and sign in to that account. The link expires in one hour. If you did not request this, ignore this email.`,
        html: `<p>To connect guest appointments to your Eldavise account, <a href="${claimUrl}">verify your email</a> and sign in to that account.</p><p>The link expires in one hour. If you did not request this, ignore this email.</p>`,
      });
    } catch (error) {
      await execute("DELETE FROM guestclaimtokens WHERE tokenhash = @tokenHash", { tokenHash });
      throw error;
    }
    res.json({ message: "Check your email for a verification link." });
  });

  route("post", "/api/guest-claims/confirm", auth, async (req, res) => {
    if (typeof req.body.token !== "string" || !/^[a-f0-9]{64}$/.test(req.body.token))
      return res.status(400).json({ error: "This verification link is invalid or has expired." });
    const claimed = await transaction(async (client) => {
      const rows = await query(
        `UPDATE guestclaimtokens SET usedat = CURRENT_TIMESTAMP
         WHERE tokenhash = @tokenHash AND userid = @userId
         AND usedat IS NULL AND expiresat > CURRENT_TIMESTAMP
         RETURNING userid`,
        { tokenHash: hashResetToken(req.body.token), userId: req.user.id },
        client,
      );
      if (!rows.length) return false;
      await attachGuestOrdersToUser(req.user, client);
      return true;
    });
    if (!claimed)
      return res.status(400).json({ error: "This verification link is invalid, expired, or belongs to another account." });
    res.json({ message: "Your guest appointments have been added to your account." });
  });

  route("post", "/api/forgot-password", emailLimit, async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!email)
      return res
        .status(400)
        .json({ error: "Enter the email address for your account" });
    if (!validEmail(email))
      return res.status(400).json({ error: "Enter a valid email address" });
    if (!resetMailer)
      return res
        .status(503)
        .json({
          error:
            "Password reset email is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM, then restart the server.",
        });
    const user = (
      await query(
        "SELECT Id AS id, Name AS name, Email AS email FROM Users WHERE Email = @email",
        { email },
      )
    )[0];
    if (user) {
      const token = crypto.randomBytes(32).toString("hex");
      const tokenHash = hashResetToken(token);
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      await execute(
        "DELETE FROM PasswordResetTokens WHERE UserId = @userId OR ExpiresAt < CURRENT_TIMESTAMP",
        { userId: user.id },
      );
      await execute(
        "INSERT INTO PasswordResetTokens (UserId, TokenHash, ExpiresAt) VALUES (@userId, @tokenHash, @expiresAt)",
        { userId: user.id, tokenHash, expiresAt },
      );
      const resetUrl = `${APP_URL}/?reset=${token}`;
      await resetMailer.sendMail({
        from: env.SMTP_FROM || env.SMTP_USER,
        to: user.email,
        subject: "Reset your Eldavise password",
        text: `Hello ${user.name},\n\nReset your Eldavise password here: ${resetUrl}\n\nThis link expires in one hour and can only be used once.`,
        html: `<p>Hello ${escapeHtml(user.name)},</p><p><a href="${resetUrl}">Reset your Eldavise password</a></p><p>This link expires in one hour and can only be used once.</p>`,
      });
    }
    res.json({
      message:
        "If an account exists for that email, a password reset link has been sent.",
    });
  });

  route("post", "/api/reset-password", loginLimit, async (req, res) => {
    const { token, password } = req.body;
    if (!token || !password)
      return res
        .status(400)
        .json({ error: "A valid reset link and password are required" });
    if (!validPassword(password))
      return res
        .status(400)
        .json({
          error:
            "Password must be 8+ characters with uppercase, lowercase, and a number",
        });
    const tokenHash = hashResetToken(token);
    const changed = await transaction(async (client) => {
      const reset = (
        await query(
          'UPDATE PasswordResetTokens SET UsedAt = CURRENT_TIMESTAMP WHERE TokenHash = @tokenHash AND UsedAt IS NULL AND ExpiresAt > CURRENT_TIMESTAMP RETURNING UserId AS "userId"',
          { tokenHash },
          client,
        )
      )[0];
      if (!reset) return false;
      await execute(
        "UPDATE Users SET PasswordHash = @passwordHash, AuthVersion = AuthVersion + 1 WHERE Id = @userId",
        { passwordHash: hash(password), userId: reset.userId },
        client,
      );
      await execute(
        "UPDATE PasswordResetTokens SET UsedAt = CURRENT_TIMESTAMP WHERE UserId = @userId AND UsedAt IS NULL",
        { userId: reset.userId },
        client,
      );
      await execute("DELETE FROM guestclaimtokens WHERE userid = @userId", { userId: reset.userId }, client);
      return true;
    });
    if (!changed)
      return res
        .status(400)
        .json({ error: "This reset link is invalid or has expired" });
    res.json({ message: "Your password has been reset. You can now log in." });
  });

  route("post",
    "/api/orders",
    optionalAuth,
    asyncRoute(async (req, res) => {
      const {
          items = [],
          address,
          date,
          notes,
          phone = "",
          customerName = "",
          customerEmail = "",
        } = req.body,
        lines = [];
      let total = 0;
      for (const item of items) {
        const qty = Math.max(1, parseInt(item.qty) || 1),
          isService = item.type === "service";
        const table = isService ? "Services" : "Products";
        const found = (
          await query(
            `SELECT Id, Name, Price${isService ? "" : ", Stock"} FROM ${table} WHERE Id = @id AND IsActive = 1`,
            { id: item.id },
          )
        )[0];
        if (!found)
          return res
            .status(400)
            .json({ error: "An item in your cart is no longer available" });
        if (!isService && found.stock < qty)
          return res
            .status(400)
            .json({
              error: `Only ${found.stock} of ${found.name} left in stock`,
            });
        lines.push({
          type: isService ? "service" : "product",
          id: found.id,
          name: found.name,
          price: Number(found.price),
          qty,
        });
        total += Number(found.price) * qty;
      }
      if (!lines.length)
        return res.status(400).json({ error: "Your cart is empty" });
      const hasService = lines.some((line) => line.type === "service");
      if (hasService && (!address || !date))
        return res
          .status(400)
          .json({
            error: "Add an address and preferred date for service bookings",
          });
      if (
        !req.user &&
        (!hasService || lines.some((line) => line.type !== "service"))
      )
        return res
          .status(401)
          .json({
            error:
              "Please log in to order accessories. Service appointments can be booked as a guest.",
          });
      const orderName = req.user?.name || customerName.trim();
      const orderEmail = req.user?.email || normalizeEmail(customerEmail);
      const rawPhone = String(phone || req.user?.phone || "").trim();
      const orderPhone = normalizeCanadianPhone(rawPhone);
      if (!orderName)
        return res
          .status(400)
          .json({ error: "Enter your name to book a service" });
      if (!validEmail(orderEmail))
        return res
          .status(400)
          .json({ error: "Enter a valid email address for your appointment" });
      if (hasService && !rawPhone)
        return res
          .status(400)
          .json({
            error:
              "Enter a Canadian phone number so we can contact you about the appointment",
          });
      if (rawPhone && !orderPhone)
        return res
          .status(400)
          .json({
            error:
              "Enter a valid Canadian number: 10 digits after +1, with a valid area code",
          });
      const id = Date.now().toString(36) + crypto.randomBytes(3).toString("hex"),
        created = new Date().toISOString(),
        finalTotal = +total.toFixed(2);
      await transaction(async (client) => {
        if (phone && req.user)
          await execute("UPDATE Users SET Phone = @phone WHERE Id = @userId", {
            phone: orderPhone,
            userId: req.user.id,
          }, client);
        await execute(
          "INSERT INTO Orders (Id, UserId, CustomerName, CustomerEmail, ContactPhone, Total, Address, VisitDate, Notes, Status, CreatedAt) VALUES (@id, @userId, @customer, @email, @phone, @total, @address, @date, @notes, @status, @created)",
          {
            id,
            userId: req.user?.id || null,
            customer: orderName,
            email: orderEmail,
            phone: orderPhone,
            total: finalTotal,
            address: address || null,
            date: date || null,
            notes: notes || null,
            status: "New",
            created,
          },
          client,
        );
        for (const line of lines) {
          await execute(
            "INSERT INTO OrderItems (OrderId, ItemType, ItemId, ItemName, UnitPrice, Quantity) VALUES (@orderId, @type, @itemId, @name, @price, @qty)",
            {
              orderId: id,
              type: line.type,
              itemId: line.id,
              name: line.name,
              price: line.price,
              qty: line.qty,
            },
            client,
          );
          if (line.type === "product") {
            const updated = await query(
              "UPDATE Products SET Stock = Stock - @qty WHERE Id = @id AND IsActive = 1 AND Stock >= @qty RETURNING Id",
              { qty: line.qty, id: line.id },
              client,
            );
            if (!updated.length) {
              const error = new Error(`${line.name} is no longer available in that quantity.`);
              error.status = 409;
              throw error;
            }
          }
        }
        if (req.user?.id)
          await execute(
            "INSERT INTO Notifications (UserId, OrderId, Title, Message) VALUES (@userId, @orderId, @title, @message)",
            {
              userId: req.user.id,
              orderId: id,
              title: "Order received",
              message: `Order ${id} is now being reviewed by the Eldavise team.`,
            },
            client,
          );
      });
      res.json({
        id,
        userId: req.user?.id || null,
        customer: orderName,
        email: orderEmail,
        phone: orderPhone,
        guest: !req.user,
        trackingMessage: req.user
          ? ""
          : "Appointment booked. Sign in and verify your email to track it online.",
        lines,
        total: finalTotal,
        address,
        date,
        notes,
        status: "New",
        created,
      });
    }),
  );

  async function getOrders(user) {
    const orders =
      user.role === "admin"
        ? await query("SELECT * FROM Orders ORDER BY CreatedAt DESC")
        : await query(
            "SELECT * FROM Orders WHERE UserId = @userId ORDER BY CreatedAt DESC",
            { userId: user.id },
          );
    if (!orders.length) return [];
    const lines = await query(
      `SELECT * FROM OrderItems WHERE OrderId IN (${orders.map((_, i) => `@o${i}`).join(",")})`,
      Object.fromEntries(orders.map((order, i) => [`o${i}`, order.id])),
    );
    return orders.map((order) => ({
      id: order.id,
      userId: order.userid,
      customer: order.customername,
      email: order.customeremail,
      phone: order.contactphone || "",
      lines: lines
        .filter((line) => line.orderid === order.id)
        .map((line) => ({
          type: line.itemtype,
          id: line.itemid,
          name: line.itemname,
          price: Number(line.unitprice),
          qty: line.quantity,
        })),
      total: Number(order.total),
      address: order.address || "",
      date: order.visitdate
        ? new Date(order.visitdate).toISOString().slice(0, 10)
        : "",
      notes: order.notes || "",
      status: order.status,
      created: order.createdat,
    }));
  }
  route("get", "/api/admin/users", auth, admin, async (req, res) =>
    res.json(
      await query(`SELECT name, email, phone, created, customertype AS "customerType", appointments FROM (
    SELECT u.Name AS name, u.Email AS email, COALESCE(NULLIF(u.Phone, ''), (SELECT o.ContactPhone FROM Orders o WHERE o.UserId = u.Id AND NULLIF(o.ContactPhone, '') IS NOT NULL ORDER BY o.CreatedAt DESC LIMIT 1), '') AS phone, u.CreatedAt AS created, 'Account' AS customerType,
      (SELECT COUNT(*) FROM Orders o WHERE o.UserId = u.Id) AS appointments
    FROM Users u WHERE u.Role = 'customer'
    UNION ALL
    SELECT MAX(o.CustomerName) AS name, LOWER(o.CustomerEmail) AS email, COALESCE(MAX(o.ContactPhone), '') AS phone,
      MIN(o.CreatedAt) AS created, 'Guest booking' AS customerType, COUNT(*) AS appointments
    FROM Orders o WHERE o.UserId IS NULL AND o.CustomerEmail IS NOT NULL
    GROUP BY LOWER(o.CustomerEmail)
  ) AS customers ORDER BY created DESC`),
    ),
  );

  route("get", "/api/orders", auth, async (req, res) =>
    res.json(await getOrders(req.user)),
  );
  route("get", "/api/notifications", auth, async (req, res) =>
    res.json(
      await query(
        'SELECT Id AS id, OrderId AS "orderId", Title AS title, Message AS message, IsRead AS "isRead", CreatedAt AS created FROM Notifications WHERE UserId = @userId ORDER BY CreatedAt DESC',
        { userId: req.user.id },
      ),
    ),
  );
  route("patch", "/api/notifications/:id/read", auth, async (req, res) => {
    await execute(
      "UPDATE Notifications SET IsRead = 1 WHERE Id = @id AND UserId = @userId",
      { id: req.params.id, userId: req.user.id },
    );
    res.json({ ok: true });
  });

  route("get", "/api/admin/summary", auth, admin, async (req, res) => {
    const summary = (
      await query(
        'SELECT (SELECT COUNT(*) FROM Users WHERE Role = \'customer\') AS customers, (SELECT COUNT(*) FROM Orders) AS orders, (SELECT COUNT(*) FROM Orders WHERE Status IN (\'New\',\'Confirmed\',\'In progress\')) AS "openOrders", (SELECT COALESCE(SUM(Total), 0) FROM Orders WHERE Status <> \'Cancelled\') AS revenue',
      )
    )[0];
    res.json({
      customers: Number(summary.customers),
      orders: Number(summary.orders),
      openOrders: Number(summary.openOrders),
      revenue: Number(summary.revenue),
    });
  });

  route("patch",
    "/api/orders/:id",
    auth,
    admin,
    asyncRoute(async (req, res) => {
      const allowed = [
        "New",
        "Confirmed",
        "In progress",
        "Completed",
        "Cancelled",
      ];
      if (!allowed.includes(req.body.status))
        return res.status(400).json({ error: "Invalid order status" });
      const order = (
        await query("SELECT * FROM Orders WHERE Id = @id", {
          id: req.params.id,
        })
      )[0];
      if (!order) return res.status(404).json({ error: "Order not found" });
      await execute("UPDATE Orders SET Status = @status WHERE Id = @id", {
        status: req.body.status,
        id: req.params.id,
      });
      if (order.userid) {
        await execute(
          "INSERT INTO Notifications (UserId, OrderId, Title, Message) VALUES (@userId, @orderId, @title, @message)",
          {
            userId: order.userid,
            orderId: order.id,
            title: "Order status updated",
            message: `Order ${order.id} is now ${req.body.status}.`,
          },
        );
      } else if (resetMailer && order.customeremail) {
        try {
          await resetMailer.sendMail({
            from: env.SMTP_FROM || env.SMTP_USER,
            to: order.customeremail,
            subject: `Eldavise appointment ${order.id} update`,
            text: `Hello ${order.customername},\n\nYour Eldavise appointment ${order.id} is now ${req.body.status}. Sign in and verify your email to track it online.`,
            html: `<p>Hello ${escapeHtml(order.customername)},</p><p>Your Eldavise appointment <b>${escapeHtml(order.id)}</b> is now <b>${escapeHtml(req.body.status)}</b>.</p><p>Sign in and verify your email to track it online.</p>`,
          });
        } catch (error) {
          console.error("Could not email guest order update:", error.message);
        }
      }
      res.json({ ok: true });
    }),
  );
  route("post", "/api/products", auth, admin, async (req, res) => {
    const {
      name,
      price,
      stock,
      category,
      desc,
      brand,
      variant,
      compatibility,
      size,
      imageUrl,
    } = req.body;
    if (!name || !(price >= 0))
      return res.status(400).json({ error: "Name and price are required" });
    const product = {
      id: "p" + Date.now(),
      name,
      category: category || "Other",
      desc: desc || "",
      price: +price,
      stock: parseInt(stock) || 0,
      brand: brand || "",
      variant: variant || "",
      compatibility: compatibility || "",
      size: size || "",
      imageUrl: imageUrl || "",
    };
    await execute(
      "INSERT INTO Products (Id, Name, Category, Description, Price, Stock, Brand, Variant, Compatibility, Size, ImageUrl) VALUES (@id, @name, @category, @desc, @price, @stock, @brand, @variant, @compatibility, @size, @imageUrl)",
      product,
    );
    res.json(product);
  });
  route("post", "/api/services", auth, admin, async (req, res) => {
    const { name, desc, price } = req.body;
    if (!name || !(Number(price) >= 0))
      return res
        .status(400)
        .json({ error: "Service name and price are required" });
    const service = {
      id: "s" + Date.now(),
      name: name.trim(),
      desc: (desc || "").trim(),
      price: Number(price),
    };
    await execute(
      "INSERT INTO Services (Id, Name, Description, Price) VALUES (@id, @name, @description, @price)",
      {
        id: service.id,
        name: service.name,
        description: service.desc,
        price: service.price,
      },
    );
    res.json(service);
  });
  route("delete", "/api/products/:id", auth, admin, async (req, res) => {
    await execute("UPDATE Products SET IsActive = 0 WHERE Id = @id", {
      id: req.params.id,
    });
    res.json({ ok: true });
  });

  app.use((error, req, res, next) => {
    console.error(`${req.method} ${req.path} failed:`, error.message);
    if (res.headersSent) return next(error);
    if (error.status === 409) return res.status(409).json({ error: error.message });
    res
      .status(500)
      .json({ error: "The request could not be completed. Please try again." });
  });

  async function initialize() {
    await pool.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
    await seed();
  }

  return { app, initialize };
}

if (require.main === module) {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL must be set to a PostgreSQL connection string.");
    process.exitCode = 1;
  } else {
    types.setTypeParser(1700, Number);
    types.setTypeParser(20, Number);
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      enableChannelBinding: true,
    });
    const { app, initialize } = createApp({ pool });
    initialize()
      .then(() =>
        app.listen(process.env.PORT || 3000, () =>
          console.log(`Eldavise listening on port ${process.env.PORT || 3000}`),
        ),
      )
      .catch(async (error) => {
        console.error("Could not initialize PostgreSQL:", error.message);
        await pool.end();
        process.exitCode = 1;
      });
  }
}

module.exports = { createApp };
