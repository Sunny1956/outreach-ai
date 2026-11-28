require('dotenv').config();

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { parse } = require('csv-parse/sync');

const crypto = require('crypto');

const db = require('./src/db');
const { requireLogin } = require('./src/auth');

const mailer = require('./src/mailer');
const social = require('./src/social');


const app = express();
const PORT = process.env.PORT || 3000;

const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days in ms
const AUTH_COOKIE_NAME = 'oureach_auth';
const AUTH_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';

function createAuthToken(userId) {
  const expiresAt = Date.now() + SESSION_MAX_AGE;
  const payload = Buffer.from(JSON.stringify({ userId, expiresAt })).toString('base64url');
  const hmac = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${hmac}`;
}

function verifyAuthToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, hmac] = parts;
  const expectedHmac = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  if (hmac !== expectedHmac) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.userId || !data.expiresAt) return null;
    if (Date.now() > data.expiresAt) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function parseCookies(header) {
  const list = {};
  if (!header) return list;
  header.split(';').forEach(c => {
    const parts = c.split('=');
    const name = parts[0].trim();
    if (name) list[name] = decodeURIComponent((parts[1] || '').trim());
  });
  return list;
}

function attachAuthCookie(res, userId) {
  const token = createAuthToken(userId);
  const isSecure = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
  const cookieStr = `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${30 * 24 * 60 * 60}; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', cookieStr);
}

function removeAuthCookie(res) {
  res.setHeader('Set-Cookie', `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

// Redirect middleware for HTML page routes (redirects to /login instead of returning JSON 401)
function requireLoginPage(req, res, next) {
  if (!req.session || !req.session.userId) {
    // Check stateless auth cookie too (needed if session expired but cookie is still valid)
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[AUTH_COOKIE_NAME];
    if (token) {
      const data = verifyAuthToken(token);
      if (data && data.userId) {
        if (!req.session) req.session = {};
        req.session.userId = data.userId;
        return next();
      }
    }
    return res.redirect('/login');
  }
  next();
}

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: AUTH_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    maxAge: SESSION_MAX_AGE,
    httpOnly: true,
    sameSite: 'lax'
  }
}));

// Stateless persistent 30-day session recovery (survives Vercel container restarts)
app.use((req, res, next) => {
  if (req.session && req.session.userId) return next();
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[AUTH_COOKIE_NAME];
  if (token) {
    const data = verifyAuthToken(token);
    if (data && data.userId) {
      if (!req.session) req.session = {};
      req.session.userId = data.userId;
    }
  }
  next();
});

// Initialize DB (MongoDB or file) once before the first request
app.use(async (req, res, next) => {
  try { await db.initialize(); } catch (e) { console.error('DB init error:', e.message); }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));


// ---------- PUBLIC ROUTES ----------
// Root → public landing page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});
// Clean URL: /login
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
// Clean URL: /dashboard (protected — redirect to /login if not authenticated)
app.get('/dashboard', requireLoginPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});
// Clean URL: /about
app.get('/about', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'about.html'));
});

// ---------- .HTML → CLEAN URL REDIRECTS (301 permanent) ----------
app.get('/index.html',     (req, res) => res.redirect(301, '/'));
app.get('/landing.html',   (req, res) => res.redirect(301, '/'));
app.get('/login.html',     (req, res) => res.redirect(301, '/login'));
app.get('/dashboard.html', (req, res) => res.redirect(301, '/dashboard'));
app.get('/about.html',     (req, res) => res.redirect(301, '/about'));

const isVercel = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadDir = isVercel ? path.join('/tmp', 'uploads') : path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (e) {}
}
const upload = multer({ dest: uploadDir });

// ---------- OTP STORE (in-memory, keyed by email) ----------
// { email: { otp, expiresAt, name, attempts } }
const otpStore = new Map();

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// ---------- AUTH ----------

// STEP 1: Request OTP (pre-signup verification)
app.post('/api/auth/send-otp', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email and password are all required.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  const data = db.load();
  if (data.users.find(u => u.email.toLowerCase() === email.toLowerCase())) {
    return res.status(409).json({ error: 'An account with that email already exists.' });
  }

  // Rate limiting: don't resend within 60 seconds
  const existing = otpStore.get(email.toLowerCase());
  if (existing && (existing.expiresAt - 9 * 60 * 1000) > Date.now()) {
    const waitSec = Math.ceil(((existing.expiresAt - 9 * 60 * 1000) - Date.now()) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another code.` });
  }

  const otp = generateOtp();
  const passwordHash = await bcrypt.hash(password, 10);
  otpStore.set(email.toLowerCase(), {
    otp,
    passwordHash,
    name,
    email,
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0
  });

  try {
    await mailer.sendOtpEmail(email, otp, name);
  } catch (e) {
    console.error('OTP email error:', e.message);
    // Still proceed — OTP is in console/store even if email delivery fails
  }

  res.json({
    ok: true,
    demo: !process.env.SYSTEM_SMTP_USER,
    demoOtp: !process.env.SYSTEM_SMTP_USER ? otp : undefined
  });
});


// STEP 2: Verify OTP and complete signup
app.post('/api/auth/verify-otp', async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ error: 'Email and OTP code are required.' });
  }

  const entry = otpStore.get(email.toLowerCase());
  if (!entry) {
    return res.status(400).json({ error: 'No pending verification for this email. Please request a new code.' });
  }
  if (Date.now() > entry.expiresAt) {
    otpStore.delete(email.toLowerCase());
    return res.status(400).json({ error: 'Verification code has expired. Please request a new one.' });
  }

  entry.attempts = (entry.attempts || 0) + 1;
  if (entry.attempts > 5) {
    otpStore.delete(email.toLowerCase());
    return res.status(429).json({ error: 'Too many incorrect attempts. Please request a new code.' });
  }

  if (String(otp).trim() !== String(entry.otp)) {
    const remaining = 5 - entry.attempts;
    return res.status(400).json({ error: `Incorrect code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.` });
  }

  // OTP correct — create the user account
  const data = db.load();
  if (data.users.find(u => u.email.toLowerCase() === email.toLowerCase())) {
    otpStore.delete(email.toLowerCase());
    return res.status(409).json({ error: 'An account with that email already exists.' });
  }
  const user = {
    id: db.nextId(),
    name: entry.name,
    email: entry.email,
    passwordHash: entry.passwordHash,
    isVerified: true,
    createdAt: new Date().toISOString()
  };
  data.users.push(user);
  db.save(data);
  otpStore.delete(email.toLowerCase());

  req.session.userId = user.id;
  req.session.cookie.maxAge = SESSION_MAX_AGE; // 30-day session window
  attachAuthCookie(res, user.id);
  res.json({ id: user.id, name: user.name, email: user.email, isVerified: true });
});

// RESEND OTP
app.post('/api/auth/resend-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  const entry = otpStore.get(email.toLowerCase());
  if (!entry) {
    return res.status(400).json({ error: 'No pending verification. Please start signup again.' });
  }

  // Rate limit: 60 second cooldown
  const sentAt = entry.expiresAt - 10 * 60 * 1000;
  if (Date.now() - sentAt < 60 * 1000) {
    const waitSec = Math.ceil(60 - (Date.now() - sentAt) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before resending.` });
  }

  const newOtp = generateOtp();
  entry.otp = newOtp;
  entry.expiresAt = Date.now() + 10 * 60 * 1000;
  entry.attempts = 0;
  otpStore.set(email.toLowerCase(), entry);

  try {
    await mailer.sendOtpEmail(email, newOtp, entry.name);
  } catch (e) {
    console.error('Resend OTP error:', e.message);
  }

  res.json({
    ok: true,
    demo: !process.env.SYSTEM_SMTP_USER,
    demoOtp: !process.env.SYSTEM_SMTP_USER ? newOtp : undefined
  });
});


// ---------- login OTP store (email → { otp, userId, name, expiresAt, attempts }) ----------
const loginOtpStore = new Map();
// ---------- password reset OTP store (email → { otp, expiresAt, attempts })
const resetOtpStore = new Map();

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const data = db.load();
  const user = data.users.find(u => u.email.toLowerCase() === (email || '').toLowerCase());
  if (!user || !(await bcrypt.compare(password || '', user.passwordHash))) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }

  // Generate & email a login OTP
  const otp = generateOtp();
  loginOtpStore.set(user.email.toLowerCase(), {
    otp,
    userId: user.id,
    name: user.name,
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0
  });

  try {
    await mailer.sendLoginOtpEmail(user.email, otp, user.name);
  } catch (e) {
    console.error('Login OTP email error:', e.message);
  }

  res.json({
    ok: true,
    email: user.email,
    demo: !process.env.SYSTEM_SMTP_USER,
    demoOtp: !process.env.SYSTEM_SMTP_USER ? otp : undefined
  });
});

// STEP 2: Verify login OTP and establish session
app.post('/api/auth/verify-login-otp', async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ error: 'Email and OTP are required.' });

  const entry = loginOtpStore.get(email.toLowerCase());
  if (!entry) return res.status(400).json({ error: 'No pending login for this email. Please log in again.' });
  if (Date.now() > entry.expiresAt) {
    loginOtpStore.delete(email.toLowerCase());
    return res.status(400).json({ error: 'Login code has expired. Please log in again.' });
  }

  entry.attempts = (entry.attempts || 0) + 1;
  if (entry.attempts > 5) {
    loginOtpStore.delete(email.toLowerCase());
    return res.status(429).json({ error: 'Too many incorrect attempts. Please log in again.' });
  }

  if (String(otp).trim() !== String(entry.otp)) {
    const remaining = 5 - entry.attempts;
    return res.status(400).json({ error: `Incorrect code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.` });
  }

  // OTP correct — establish session
  loginOtpStore.delete(email.toLowerCase());
  const data = db.load();
  const user = data.users.find(u => u.id === entry.userId);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  req.session.userId = user.id;
  req.session.cookie.maxAge = SESSION_MAX_AGE; // 30-day session window
  attachAuthCookie(res, user.id);
  res.json({ id: user.id, name: user.name, email: user.email, isVerified: user.isVerified || false });
});

// RESEND login OTP
app.post('/api/auth/resend-login-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  const entry = loginOtpStore.get(email.toLowerCase());
  if (!entry) return res.status(400).json({ error: 'No pending login. Please log in again.' });

  const sentAt = entry.expiresAt - 10 * 60 * 1000;
  if (Date.now() - sentAt < 60 * 1000) {
    const waitSec = Math.ceil(60 - (Date.now() - sentAt) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before resending.` });
  }

  const newOtp = generateOtp();
  entry.otp = newOtp;
  entry.expiresAt = Date.now() + 10 * 60 * 1000;
  entry.attempts = 0;
  loginOtpStore.set(email.toLowerCase(), entry);

  try {
    await mailer.sendLoginOtpEmail(email, newOtp, entry.name);
  } catch (e) {
    console.error('Resend login OTP error:', e.message);
  }

  res.json({
    ok: true,
    demo: !process.env.SYSTEM_SMTP_USER,
    demoOtp: !process.env.SYSTEM_SMTP_USER ? newOtp : undefined
  });
});

// ---------- PASSWORD RESET ----------
// Request password reset OTP
app.post('/api/auth/request-reset', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  const data = db.load();
  const user = data.users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'No user with that email.' });
  // Rate limit: 60s cooldown
  const existing = resetOtpStore.get(email.toLowerCase());
  if (existing && (existing.expiresAt - 9 * 60 * 1000) > Date.now()) {
    const waitSec = Math.ceil(((existing.expiresAt - 9 * 60 * 1000) - Date.now()) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another code.` });
  }
  const otp = generateOtp();
  resetOtpStore.set(email.toLowerCase(), {
    otp,
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0,
    userId: user.id,
    name: user.name
  });
  try { await mailer.sendOtpEmail(email, otp, user.name); } catch (e) { console.error('Reset OTP email error:', e.message); }
  res.json({ ok: true, demo: !process.env.SYSTEM_SMTP_USER, demoOtp: !process.env.SYSTEM_SMTP_USER ? otp : undefined });
});

// Verify reset OTP (step 2)
app.post('/api/auth/verify-reset-otp', async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ error: 'Email and OTP are required.' });
  const entry = resetOtpStore.get(email.toLowerCase());
  if (!entry) return res.status(400).json({ error: 'No pending reset for this email.' });
  if (Date.now() > entry.expiresAt) { resetOtpStore.delete(email.toLowerCase()); return res.status(400).json({ error: 'Code expired.' }); }
  entry.attempts = (entry.attempts || 0) + 1;
  if (entry.attempts > 5) { resetOtpStore.delete(email.toLowerCase()); return res.status(429).json({ error: 'Too many attempts.' }); }
  if (String(otp).trim() !== String(entry.otp)) {
    const remaining = 5 - entry.attempts;
    return res.status(400).json({ error: `Incorrect code. ${remaining} attempts remaining.` });
  }
  res.json({ ok: true });
});

// Resend reset OTP
app.post('/api/auth/resend-reset-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  const entry = resetOtpStore.get(email.toLowerCase());
  if (!entry) return res.status(400).json({ error: 'No pending reset.' });
  const sentAt = entry.expiresAt - 10 * 60 * 1000;
  if (Date.now() - sentAt < 60 * 1000) { const waitSec = Math.ceil(60 - (Date.now() - sentAt) / 1000); return res.status(429).json({ error: `Please wait ${waitSec}s before resending.` }); }
  const newOtp = generateOtp();
  entry.otp = newOtp;
  entry.expiresAt = Date.now() + 10 * 60 * 1000;
  entry.attempts = 0;
  resetOtpStore.set(email.toLowerCase(), entry);
  try { await mailer.sendOtpEmail(email, newOtp, entry.name); } catch (e) { console.error('Resend reset OTP error:', e.message); }
  res.json({ ok: true, demo: !process.env.SYSTEM_SMTP_USER, demoOtp: !process.env.SYSTEM_SMTP_USER ? newOtp : undefined });
});

// Reset password using verified OTP
app.post('/api/auth/reset-password', async (req, res) => {
  const { email, otp, newPassword } = req.body;
  if (!email || !otp || !newPassword) return res.status(400).json({ error: 'Email, OTP and new password are required.' });
  if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const entry = resetOtpStore.get(email.toLowerCase());
  if (!entry) return res.status(400).json({ error: 'No pending reset.' });
  if (Date.now() > entry.expiresAt) { resetOtpStore.delete(email.toLowerCase()); return res.status(400).json({ error: 'Code expired.' }); }
  if (String(otp).trim() !== String(entry.otp)) { return res.status(400).json({ error: 'Invalid OTP.' }); }
  const data = db.load();
  const user = data.users.find(u => u.id === entry.userId);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const passwordHash = await bcrypt.hash(newPassword, 10);
  user.passwordHash = passwordHash;
  db.save(data);
  resetOtpStore.delete(email.toLowerCase());
  res.json({ ok: true });
});

// LOGOUT


app.post('/api/auth/logout', (req, res) => {
  removeAuthCookie(res);
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireLogin, (req, res) => {
  const data = db.load();
  const user = data.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  res.json({ id: user.id, name: user.name, email: user.email, isVerified: user.isVerified || false });
});

// ---------- CONNECTED ACCOUNTS (email + social) ----------

app.get('/api/accounts', requireLogin, (req, res) => {
  const data = db.load();
  const accounts = data.accounts
    .filter(a => a.userId === req.session.userId)
    .map(a => ({ ...a, smtpPass: undefined })); // never send the password back
  res.json(accounts);
});

app.post('/api/accounts/connect', requireLogin, async (req, res) => {
  const { platform, handle, smtpHost, smtpPort, smtpUser, smtpPass } = req.body;
  if (!platform || !handle) {
    return res.status(400).json({ error: 'Platform and handle/email are required.' });
  }

  if (platform === 'email') {
    if (!smtpUser || !smtpPass) {
      return res.status(400).json({ error: 'SMTP email and password (or app password) are required to connect email.' });
    }
    try {
      await mailer.verifyAccount({ smtpHost, smtpPort, smtpUser, smtpPass });
    } catch (e) {
      return res.status(400).json({ error: 'Could not verify SMTP login. Check host/port/app-password. (' + e.message + ')' });
    }
  }

  const data = db.load();
  const existing = data.accounts.find(a => a.userId === req.session.userId && a.platform === platform);
  const record = {
    id: existing ? existing.id : db.nextId(),
    userId: req.session.userId,
    platform,
    handle,
    smtpHost: smtpHost || null,
    smtpPort: smtpPort || null,
    smtpUser: smtpUser || null,
    smtpPass: smtpPass || null,
    connectedAt: new Date().toISOString()
  };
  if (existing) {
    Object.assign(existing, record);
  } else {
    data.accounts.push(record);
  }
  db.save(data);
  res.json({ ...record, smtpPass: undefined });
});

app.delete('/api/accounts/:platform', requireLogin, (req, res) => {
  const data = db.load();
  data.accounts = data.accounts.filter(a => !(a.userId === req.session.userId && a.platform === req.params.platform));
  db.save(data);
  res.json({ ok: true });
});

// ---------- LEADS ----------

app.get('/api/leads', requireLogin, (req, res) => {
  const data = db.load();
  res.json(data.leads.filter(l => l.userId === req.session.userId));
});

app.post('/api/leads/upload', requireLogin, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  let records;
  try {
    const content = fs.readFileSync(req.file.path, 'utf-8');
    records = parse(content, { columns: true, skip_empty_lines: true, trim: true });
  } catch (e) {
    return res.status(400).json({ error: 'Could not parse CSV: ' + e.message });
  } finally {
    fs.unlink(req.file.path, () => {});
  }

  const data = db.load();
  const added = [];
  for (const r of records) {
    const lead = {
      id: db.nextId(),
      userId: req.session.userId,
      name: r.name || r.Name || '',
      email: r.email || r.Email || '',
      instagram: r.instagram || r.Instagram || '',
      facebook: r.facebook || r.Facebook || '',
      twitter: r.twitter || r.Twitter || '',
      linkedin: r.linkedin || r.LinkedIn || r.Linkedin || '',
      source: r.source || 'csv-upload',
      createdAt: new Date().toISOString()
    };
    data.leads.push(lead);
    added.push(lead);
  }
  db.save(data);
  res.json({ added: added.length, leads: added });
});

app.post('/api/leads/manual', requireLogin, (req, res) => {
  const { name, email, instagram, facebook, twitter, linkedin } = req.body;
  if (!name) return res.status(400).json({ error: 'Lead name is required.' });
  const data = db.load();
  const lead = {
    id: db.nextId(),
    userId: req.session.userId,
    name, email: email || '', instagram: instagram || '', facebook: facebook || '',
    twitter: twitter || '', linkedin: linkedin || '', source: 'manual',
    createdAt: new Date().toISOString()
  };
  data.leads.push(lead);
  db.save(data);
  res.json(lead);
});

app.delete('/api/leads/:id', requireLogin, (req, res) => {
  const data = db.load();
  data.leads = data.leads.filter(l => !(l.id === req.params.id && l.userId === req.session.userId));
  db.save(data);
  res.json({ ok: true });
});

// ---------- CAMPAIGNS ----------

app.get('/api/campaigns', requireLogin, (req, res) => {
  const data = db.load();
  const campaigns = data.campaigns.filter(c => c.userId === req.session.userId);
  const withLogs = campaigns.map(c => ({
    ...c,
    logs: data.logs.filter(l => l.campaignId === c.id)
  }));
  res.json(withLogs);
});

app.post('/api/campaigns', requireLogin, (req, res) => {
  const { name, channel, subject, message, leadIds } = req.body;
  if (!name || !channel || !message || !Array.isArray(leadIds) || leadIds.length === 0) {
    return res.status(400).json({ error: 'Name, channel, message and at least one lead are required.' });
  }
  const data = db.load();
  const campaign = {
    id: db.nextId(),
    userId: req.session.userId,
    name, channel, subject: subject || '', message, leadIds,
    status: 'draft',
    createdAt: new Date().toISOString()
  };
  data.campaigns.push(campaign);
  db.save(data);
  res.json(campaign);
});

app.post('/api/campaigns/:id/launch', requireLogin, async (req, res) => {
  const data = db.load();
  const campaign = data.campaigns.find(c => c.id === req.params.id && c.userId === req.session.userId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });

  const account = data.accounts.find(a => a.userId === req.session.userId && a.platform === campaign.channel);
  if (!account) {
    return res.status(400).json({ error: `Connect a ${campaign.channel} account before launching this campaign.` });
  }

  const leads = data.leads.filter(l => campaign.leadIds.includes(l.id));
  const results = [];

  for (const lead of leads) {
    let result;
    try {
      if (campaign.channel === 'email') {
        if (!lead.email) {
          result = { success: false, detail: 'Lead has no email address on file.' };
        } else {
          await mailer.sendMail(account, {
            to: lead.email,
            subject: campaign.subject || campaign.name,
            text: campaign.message.replace(/\{\{name\}\}/g, lead.name || 'there')
          });
          result = { success: true, detail: `Email sent to ${lead.email}` };
        }
      } else {
        const handle = lead[campaign.channel];
        if (!handle) {
          result = { success: false, detail: `Lead has no ${campaign.channel} handle on file.` };
        } else {
          result = await social.send(campaign.channel, handle, campaign.message.replace(/\{\{name\}\}/g, lead.name || 'there'));
        }
      }
    } catch (e) {
      result = { success: false, detail: e.message };
    }

    const log = {
      id: db.nextId(),
      campaignId: campaign.id,
      leadId: lead.id,
      platform: campaign.channel,
      success: !!result.success,
      detail: result.detail,
      sentAt: new Date().toISOString()
    };
    data.logs.push(log);
    results.push(log);
  }

  campaign.status = 'sent';
  campaign.launchedAt = new Date().toISOString();
  db.save(data);
  res.json({ campaign, results });
});

// ---------- DASHBOARD ----------

app.get('/api/dashboard/stats', requireLogin, (req, res) => {
  const data = db.load();
  const userId = req.session.userId;
  const platforms = ['email', 'instagram', 'facebook', 'twitter', 'linkedin'];

  const campaignIds = data.campaigns.filter(c => c.userId === userId).map(c => c.id);
  const logs = data.logs.filter(l => campaignIds.includes(l.campaignId));

  const byPlatform = platforms.map(p => {
    const platformLogs = logs.filter(l => l.platform === p);
    return {
      platform: p,
      connected: !!data.accounts.find(a => a.userId === userId && a.platform === p),
      sent: platformLogs.filter(l => l.success).length,
      failed: platformLogs.filter(l => !l.success).length
    };
  });

  const recentActivity = logs
    .slice()
    .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt))
    .slice(0, 15)
    .map(l => {
      const lead = data.leads.find(x => x.id === l.leadId);
      const campaign = data.campaigns.find(x => x.id === l.campaignId);
      return { ...l, leadName: lead ? lead.name : 'Unknown lead', campaignName: campaign ? campaign.name : 'Unknown campaign' };
    });

  res.json({
    totalLeads: data.leads.filter(l => l.userId === userId).length,
    totalCampaigns: data.campaigns.filter(c => c.userId === userId).length,
    totalSent: logs.filter(l => l.success).length,
    totalFailed: logs.filter(l => !l.success).length,
    byPlatform,
    recentActivity,
    demoMode: social.DEMO_MODE
  });
});

app.get('/reset', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset.html')));

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n🚀 Oureach.ai running at http://localhost:${PORT}`);
    console.log(`📧 OTP Emails: ${process.env.SYSTEM_SMTP_USER ? 'LIVE (via ' + process.env.SYSTEM_SMTP_USER + ')' : 'DEMO (OTPs logged to console)'}`);
    console.log(`🌐 DEMO_MODE=${social.DEMO_MODE} (social sends are ${social.DEMO_MODE ? 'simulated' : 'real'})`);
    console.log(`\nPress Ctrl+C to stop.\n`);
  });
}

module.exports = app;

