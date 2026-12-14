# Eldavise

**Eldavise digital helpers**

A lightweight service-booking and accessories storefront for customers who need practical help with phones, laptops, printers, and home technology.

The application combines a static browser interface with an Express API. Customers can browse services and products, create an account, place orders, and track notifications. Administrators can review orders, update statuses, and manage accessory inventory.

## Features

- Service catalogue for printer, laptop, and phone support
- Accessories storefront with category and brand filtering
- Customer registration and login
- Password hashing with Node.js `scrypt`
- Service bookings with address, preferred date, and notes
- Accessory stock tracking during checkout
- Customer order history and notifications
- Admin dashboard with order metrics and status updates
- Admin product creation and soft deletion
- Signed bearer tokens for authenticated API requests

## Technology

- Node.js
- Express 4
- PostgreSQL (including Neon)
- `pg`
- Nodemailer for password-reset and guest-verification email delivery
- Vanilla HTML, CSS, and JavaScript

## Requirements

- Node.js 18 or newer
- A PostgreSQL database and a `DATABASE_URL` connection string
- An SMTP account for password reset and guest-booking verification emails

The server creates the PostgreSQL tables in `apps/web/schema.sql` at startup.
This is a fresh PostgreSQL installation: existing SQL Server data is not
automatically migrated.

## Installation

```powershell
npm install
```

Configure the connection in the environment for your PostgreSQL instance:

```powershell
$env:PORT = "3000"
$env:SECRET = "replace-with-a-long-random-secret"
$env:APP_URL = "http://localhost:3000"
$env:DATABASE_URL = "postgresql://USER:PASSWORD@HOST:5432/DATABASE"
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "ReplaceWithUniquePassword123"
$env:SMTP_HOST = "smtp.example.com"
$env:SMTP_PORT = "587"
$env:SMTP_SECURE = "false"
$env:SMTP_USER = "your-smtp-user"
$env:SMTP_PASS = "your-smtp-password"
$env:SMTP_FROM = "Eldavise <no-reply@example.com>"
```

Use a private database account and never commit the connection string.

## Run Locally

```powershell
npm start
```

Open [http://localhost:3000](http://localhost:3000) in a browser.

The server connects to PostgreSQL, creates the schema, seeds empty tables from
`data.json`, and then starts the Express application. Seeding occurs only when
the corresponding tables are empty. A new database requires an administrator
configured through `ADMIN_EMAIL` and `ADMIN_PASSWORD`; no default account is
provided. The password must be at least 12 characters and contain uppercase,
lowercase, and a number. Remove `ADMIN_PASSWORD` from the environment after
initialization and a successful admin login.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | Not set | Set to `production` for a public deployment |
| `PORT` | `3000` | HTTP port for the Express server |
| `SECRET` | `change-me-before-going-live` | HMAC secret used to sign authentication tokens |
| `APP_URL` | `http://localhost:3000` | Public base URL used in email links |
| `ADMIN_EMAIL` | Not set | Email for the first administrator when initializing an empty database |
| `ADMIN_PASSWORD` | Not set | Password for the first administrator when initializing an empty database |
| `DATABASE_URL` | Not set | PostgreSQL connection URL; required |
| `SMTP_HOST` | Not set | SMTP server hostname for password reset and guest verification |
| `SMTP_PORT` | `587` | SMTP server port |
| `SMTP_SECURE` | `false` | Use TLS-secured SMTP transport when set to `true` |
| `SMTP_USER` | Not set | SMTP username |
| `SMTP_PASS` | Not set | SMTP password |
| `SMTP_FROM` | `SMTP_USER` | Verified sender address for transactional emails; required in production |

Set a strong `SECRET` outside development. Do not use the default value in a deployed environment.
When `NODE_ENV=production`, `SECRET` must be at least 32 characters,
`APP_URL` must be an HTTPS origin, `DATABASE_URL` must include
`sslmode=verify-full`, and `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, and
`SMTP_FROM` must be set. Generate a random secret and keep it outside source
control. On an empty production database, set `ADMIN_EMAIL` and
`ADMIN_PASSWORD` to create the first administrator; the password must be at
least 12 characters and meet the normal password requirements. Remove
`ADMIN_PASSWORD` from the hosting configuration after initialization.

Password reset and guest-booking verification require SMTP. Links expire after
one hour and can only be used once. Password resets also invalidate existing
login sessions. Production requires TLS for SMTP (STARTTLS on port 587 when
`SMTP_SECURE=false`). Authentication and email requests are rate-limited per IP in
the application process; limits reset on restart and are not shared across
multiple instances. Production trusts one reverse proxy hop, as used by the
recommended Render setup.

## Deploy on Render with Neon

1. Review `apps/web/data.json` and the storefront's contact details before
   publishing. Confirm the catalogue, prices and stock, and add a real customer
   contact address when one is available.
2. Push the intended changes to the Git branch Render will deploy. Create a
   **paid** Render Node web service connected to that branch; use `npm ci` for
   the build and `npm start` for the start command. Render's free web service
   blocks common SMTP ports and is not intended for production.
3. In Neon, open **Connect** and copy the pooled connection string directly
   into Render's `DATABASE_URL` environment variable. In that value, replace
   `sslmode=require` with `sslmode=verify-full`. Keep the credentials private;
   never paste them into Git or chat.
4. Configure Brevo transactional email and verify the sending domain using the
   DNS records Brevo provides. In Render, set the SMTP host, port, user, SMTP
   key as `SMTP_PASS`, and verified sender as `SMTP_FROM`. Confirm that the
   Brevo account is approved for transactional sending.
5. In Render, set `NODE_ENV=production`, `APP_URL=https://eldavise.ca`,
   `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and a unique random `SECRET` (for example,
   generate one locally with
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`).
   Set secrets in Render's environment settings, not in the repository. After
   the first successful startup and admin login, remove `ADMIN_PASSWORD` from
   the environment.
6. Add `eldavise.ca` under the service's **Settings → Custom Domains**. Follow
   Render's [Namecheap DNS instructions](https://render.com/docs/configure-namecheap-dns)
   using the actual values Render supplies. Preserve email-related records;
   resolve conflicting records for the website hostnames only. Verify the domain
   in Render and wait for its HTTPS certificate. Render adds the corresponding
   `www` redirect when the root domain is added.
7. Test a service booking, account registration and login, guest-email
   verification, password reset, admin login, and an accessory order. Confirm
   emails arrive and both domain variants use HTTPS. Set up and test separate
   database backups; Neon's free tier has limited recovery history. Review
   hosting, email and database limits, overages, exchange rates and taxes.

The app and tests can be prepared locally, but the above accounts, DNS changes,
service creation and billing approval must be completed by the account owner.

## Application Workflows

### Customers

1. Open the storefront and browse services or accessories.
2. Register with a name, valid email address, and password of at least eight characters containing uppercase, lowercase, and a number, or sign in.
3. Use **Forgot password?** on the login screen to receive a reset link when needed.
4. Book a service as a guest by entering a name, email, phone number, address, and preferred date; no account is needed to place the appointment.
5. Create an account or sign in with the same email, request a verification link
   from **My orders**, and open the link while signed in to that account to
   claim and track guest appointments.
6. Sign in to purchase accessories and track all orders.

The navigation has separate entry pages: `index.html` (Services/Home), `accessories.html`, `cart.html`, `orders.html`, `login.html`, `register.html`, `forgot-password.html`, and `admin.html`, stored under `apps/web/public/`. These pages share the same application shell and browser session. The admin entry redirects to an admin-only view; admin API endpoints also enforce authorization.

### Administrators

Sign in with an account whose database role is `admin`. The admin dashboard provides order summaries, status management, and accessory inventory management.

Do not commit administrator passwords or password hashes as documentation. Credentials should be issued or reset through an authorized account-management process.

## API Overview

| Method | Endpoint | Authentication | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/catalog` | Public | List active services and products |
| `POST` | `/api/register` | Public | Create a customer account |
| `POST` | `/api/login` | Public | Authenticate a user |
| `POST` | `/api/guest-claims` | Bearer token | Email a one-time guest-booking verification link |
| `POST` | `/api/guest-claims/confirm` | Bearer token | Verify the link and claim matching guest bookings |
| `POST` | `/api/forgot-password` | Public | Send a password-reset link |
| `POST` | `/api/reset-password` | Public | Set a new password with a reset token |
| `POST` | `/api/orders` | Optional for service-only guest appointments; bearer token for account orders | Create an order |
| `GET` | `/api/orders` | Bearer token | List the current user's orders |
| `GET` | `/api/notifications` | Bearer token | List user notifications |
| `PATCH` | `/api/notifications/:id/read` | Bearer token | Mark a notification as read |
| `GET` | `/api/admin/summary` | Admin token | Read dashboard metrics |
| `GET` | `/api/admin/users` | Admin token | List customer contact details |
| `PATCH` | `/api/orders/:id` | Admin token | Update an order status |
| `POST` | `/api/services` | Admin token | Add a service |
| `POST` | `/api/products` | Admin token | Add an accessory |
| `DELETE` | `/api/products/:id` | Admin token | Deactivate an accessory |

Authenticated requests use the token returned by login or registration:

```http
Authorization: Bearer <token>
```

## Project Structure

```text
.
├── apps/
│   └── web/
│       ├── data.json  # Example service/product seed data
│       ├── schema.sql # PostgreSQL schema
│       ├── server.js  # Express server, authentication, API, and database access
│       └── public/    # Browser application pages and assets
├── docs/
│   └── architecture.md
├── package.json       # Dependencies and root npm scripts
└── README.md
```

See [docs/architecture.md](docs/architecture.md) for how the app is organized and started.

## Security Notes

- Set `SECRET` to a long, random value before deployment.
- Keep database connection details outside source control where possible.
- Passwords are stored as salted `scrypt` hashes; the original passwords cannot be recovered from the stored values.
- Use HTTPS and a production-grade secret-management solution when deploying publicly.
- Review `apps/web/data.json` before publishing; the sample catalogue must be reviewed.

## Development

Run `npm test` for PostgreSQL-engine integration tests and production
configuration checks. Tests use an isolated in-memory PGlite database and fake
email; test the actual Neon connection and SMTP delivery separately before
publishing. The startup schema initializes new databases but does not migrate
existing SQL Server data or manage future schema upgrades.
