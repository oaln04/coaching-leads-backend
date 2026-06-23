const dotenv = require('dotenv');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { Pool } = require('pg');
const { Resend } = require('resend');

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const requiredEnv = ['DATABASE_URL', 'RESEND_API_KEY', 'EMAIL_FROM', 'ADMIN_TOKEN'];
const missingEnv = requiredEnv.filter((name) => !process.env[name]);

app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

class AppError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validateSubscriber(body) {
  const name = String(body.name || '').trim();
  const email = normalizeEmail(body.email);
  const age = Number(body.age);
  const goal = typeof body.goal === 'string' ? body.goal.trim() : '';

  if (!name) {
    throw new AppError(400, 'Full name is required');
  }

  if (!validateEmail(email)) {
    throw new AppError(400, 'A valid email is required');
  }

  if (!Number.isInteger(age) || age < 16) {
    throw new AppError(400, 'Age must be an integer of 16 or older');
  }

  if (goal.length > 300) {
    throw new AppError(400, 'Goal must be 300 characters or fewer');
  }

  return {
    name,
    email,
    age,
    goal: goal || null,
  };
}

function requireConfiguredEnv(names) {
  const missing = names.filter((name) => !process.env[name]);

  if (missing.length > 0) {
    throw new AppError(500, `Server is missing required configuration: ${missing.join(', ')}`);
  }
}

async function sendWelcomeEmail({ email, name }) {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: process.env.EMAIL_FROM,
    to: [email],
    subject: "You're on the list.",
    text:
      `Hi ${name},\n\n` +
      "You're on the early access list. Coaching is coming soon, and you'll be among the first to know when it opens.\n\n" +
      "Expect only the useful launch details. No spam, no noise.\n\n" +
      'Talk soon.',
    html:
      `<p>Hi ${escapeHtml(name)},</p>` +
      "<p>You're on the early access list. Coaching is coming soon, and you'll be among the first to know when it opens.</p>" +
      '<p>Expect only the useful launch details. No spam, no noise.</p>' +
      '<p>Talk soon.</p>',
  });

  if (error) {
    throw new AppError(500, 'Welcome email could not be sent');
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const subscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      message: 'Too many signup attempts. Please try again later.',
    },
  },
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post(
  '/api/subscribe',
  subscribeLimiter,
  asyncHandler(async (req, res) => {
    const subscriber = validateSubscriber(req.body || {});
    requireConfiguredEnv(requiredEnv);
    const existing = await pool.query('SELECT id FROM subscribers WHERE email = $1', [subscriber.email]);

    if (existing.rows.length > 0) {
      throw new AppError(409, 'Email is already subscribed');
    }

    await pool.query(
      'INSERT INTO subscribers (name, email, age, goal) VALUES ($1, $2, $3, $4)',
      [subscriber.name, subscriber.email, subscriber.age, subscriber.goal],
    );

    try {
      await sendWelcomeEmail({ email: subscriber.email, name: subscriber.name });
    } catch (error) {
      console.error('Subscriber inserted, but welcome email failed:', error);
      throw error;
    }

    res.status(201).json({ message: 'Subscribed successfully' });
  }),
);

app.get(
  '/api/subscribers',
  asyncHandler(async (req, res) => {
    requireConfiguredEnv(['DATABASE_URL', 'ADMIN_TOKEN']);

    const authHeader = req.get('Authorization') || '';
    const [scheme, token] = authHeader.split(' ');

    if (scheme !== 'Bearer' || token !== process.env.ADMIN_TOKEN) {
      throw new AppError(401, 'Missing or invalid admin token');
    }

    const { rows } = await pool.query(
      'SELECT id, name, email, age, goal, created_at FROM subscribers ORDER BY created_at DESC',
    );

    res.json({ subscribers: rows });
  }),
);

app.use((_req, _res, next) => {
  next(new AppError(404, 'Route not found'));
});

app.use((error, _req, res, _next) => {
  if (error.code === '23505') {
    res.status(409).json({ error: { message: 'Email is already subscribed' } });
    return;
  }

  const statusCode = error.statusCode || 500;
  const message = statusCode === 500 ? 'Internal server error' : error.message;

  if (statusCode === 500) {
    console.error(error);
  }

  res.status(statusCode).json({
    error: {
      message,
    },
  });
});

if (missingEnv.length > 0) {
  console.warn(`Missing required environment variables: ${missingEnv.join(', ')}`);
}

if (require.main === module) {
  app.listen(port, () => {
    console.log(`Coaching leads API is running on port ${port}`);
  });
}

module.exports = app;
