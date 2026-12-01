const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const SupplierInvoice = require('./SupplierInvoice.model');
// ⚠️ point this at your existing admin auth guard
const { protect, adminOnly } = require('../../shared/middleware/auth');

const router = express.Router();

// ---------- storage (outside any public/static dir) ----------
const UPLOAD_DIR = path.join(__dirname, '..', '..', 'private_uploads', 'supplier-invoices');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED = {
  '.pdf': ['application/pdf'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) =>
      cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED[ext] && ALLOWED[ext].includes(file.mimetype)) return cb(null, true);
    cb(new Error('Only PDF, JPG, JPEG and PNG files are allowed'));
  },
});

// ✅ NEW: multi-file uploader (same rules, up to 10 files)
const uploadMany = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) =>
      cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED[ext] && ALLOWED[ext].includes(file.mimetype)) return cb(null, true);
    cb(new Error('Only PDF, JPG, JPEG and PNG files are allowed'));
  },
});

// verify real file signature, not just the extension
const hasValidSignature = (filePath) => {
  const buf = Buffer.alloc(8);
  const fd = fs.openSync(filePath, 'r');
  fs.readSync(fd, buf, 0, 8, 0);
  fs.closeSync(fd);
  return (
    buf.slice(0, 4).toString('latin1') === '%PDF' ||
    (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
    buf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  );
};

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

// ---------- mail ----------
let transporter;
const getTransporter = () => {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 15000, // ✅ NEW
      greetingTimeout: 15000,   // ✅ NEW
      socketTimeout: 30000,     // ✅ NEW
    });
  }
  return transporter;
};

// ✅ NEW: Gmail API (HTTPS, works on Render free tier). Uses your Google Cloud OAuth client.
const MailComposer = require('nodemailer/lib/mail-composer');

const buildMime = (opts) =>
  new Promise((resolve, reject) =>
    new MailComposer(opts).compile().build((err, msg) => (err ? reject(err) : resolve(msg)))
  );

const gmailEnabled = () =>
  !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && (process.env.GMAIL_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN)); // ✅ CHANGED: accepts either name

const getGmailAccessToken = async () => {
  let r;
  try {
    r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        refresh_token: process.env.GMAIL_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN, // ✅ CHANGED
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new Error('Google token endpoint unreachable: ' + e.message), { code: 'ECONNECTION' });
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error('Gmail auth failed: ' + (j.error_description || j.error || r.status)), { code: 'EAUTH' });
  return j.access_token;
};

// attachments: [{ filename, path, contentType }]
const sendViaGmail = async ({ to, subject, text, attachments }) => {
  const from = process.env.INVOICE_MAIL_FROM; // must be the Gmail account that authorized the token
  const mime = await buildMime({ from, to, subject, text, attachments });
  const token = await getGmailAccessToken();
  let r;
  try {
    r = await fetch('https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'message/rfc822' },
      body: mime,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw Object.assign(new Error('Gmail API unreachable: ' + e.message), { code: 'ECONNECTION' });
  }
  const body = await r.text();
  console.log('[supplier-invoice] Gmail API:', r.status, body.slice(0, 300));
  if (!r.ok) {
    throw Object.assign(new Error(`Gmail ${r.status}: ${body}`.slice(0, 400)), {
      code: r.status === 401 || r.status === 403 ? 'EAUTH' : r.status === 400 ? 'EENVELOPE' : 'EAPI',
    });
  }
  return JSON.parse(body).id;
};

const sendInvoiceMail = async (doc) => {
  const filePath = path.join(UPLOAD_DIR, doc.storedName);
  if (!fs.existsSync(filePath)) throw new Error('Stored invoice file not found');

  // ✅ NEW: Gmail API path (preferred when GMAIL_REFRESH_TOKEN is set)
  if (gmailEnabled()) {
    const to = String(process.env.INVOICE_RECIPIENT_EMAIL || '').trim();
    if (!EMAIL_RE.test(to)) throw Object.assign(new Error('INVOICE_RECIPIENT_EMAIL missing/invalid'), { code: 'EENVELOPE' });
    const name = path.basename(doc.originalName).replace(/[^\w.\- ]/g, '_');
    return sendViaGmail({
      to,
      subject: 'New Supplier Invoice Received',
      text: `Dear Team,\n\nA new invoice document has been uploaded by a supplier.\n\nSupplier Email: ${doc.supplierEmail}\n\nPlease find the invoice document attached.\n\nRegards,\nSupplier Invoice Portal`,
      attachments: [{ filename: name, path: filePath, contentType: doc.mimeType }],
    });
  }

  // ✅ NEW: send via Brevo HTTPS API when BREVO_API_KEY is set (SMTP is blocked on Render free tier)
  if (process.env.BREVO_API_KEY) {
    const to = String(process.env.INVOICE_RECIPIENT_EMAIL || '').trim();
    if (!EMAIL_RE.test(to)) throw Object.assign(new Error('INVOICE_RECIPIENT_EMAIL missing/invalid'), { code: 'EENVELOPE' });
    const name = path.basename(doc.originalName).replace(/[^\w.\- ]/g, '_');
    let r;
    try {
      r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: process.env.INVOICE_MAIL_FROM, name: 'Supplier Invoice Portal' },
          to: [{ email: to }],
          subject: 'New Supplier Invoice Received',
          textContent: `Dear Team,\n\nA new invoice document has been uploaded by a supplier.\n\nSupplier Email: ${doc.supplierEmail}\n\nPlease find the invoice document attached.\n\nRegards,\nSupplier Invoice Portal`,
          attachment: [{ name, content: fs.readFileSync(filePath).toString('base64') }],
        }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw Object.assign(new Error('Brevo unreachable: ' + e.message), { code: 'ECONNECTION' });
    }
    const body = await r.text();
    console.log('[supplier-invoice] Brevo:', r.status, body);
    if (!r.ok) throw Object.assign(new Error(`Brevo ${r.status}: ${body}`.slice(0, 400)), { code: r.status === 401 || r.status === 403 ? 'EAUTH' : r.status === 400 ? 'EENVELOPE' : 'EAPI' });
    return JSON.parse(body).messageId;
  }

  // ✅ NEW: fail loudly on missing config
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS)
    throw Object.assign(new Error('SMTP env vars missing'), { code: 'ECONFIG' });
  if (!EMAIL_RE.test(String(process.env.INVOICE_RECIPIENT_EMAIL || '').trim()))
    throw Object.assign(new Error('INVOICE_RECIPIENT_EMAIL missing/invalid'), { code: 'EENVELOPE' });

  const safeName = path.basename(doc.originalName).replace(/[^\w.\- ]/g, '_');
  const info = await getTransporter().sendMail({
    from: process.env.INVOICE_MAIL_FROM || process.env.SMTP_USER, // system sender, NOT supplier
    to: process.env.INVOICE_RECIPIENT_EMAIL,                      // admin-configured recipient
    subject: 'New Supplier Invoice Received',
    text:
`Dear Team,

A new invoice document has been uploaded by a supplier.

Supplier Email: ${doc.supplierEmail}

Please find the invoice document attached.

Regards,
Supplier Invoice Portal`,
    attachments: [{ filename: safeName, path: filePath, contentType: doc.mimeType }],
  });

  // ✅ NEW: confirm SMTP actually accepted the message
  console.log('[supplier-invoice] SMTP:', info.response, '| accepted:', info.accepted, '| rejected:', info.rejected);
  if (!info.accepted || !info.accepted.length || (info.rejected && info.rejected.length))
    throw Object.assign(new Error('SMTP rejected the recipient'), { code: 'EENVELOPE' });

  return info.messageId;
};

const trySend = async (doc) => {
  doc.attempts += 1;
  try {
    doc.messageId = await sendInvoiceMail(doc);
    doc.status = 'sent';
    doc.sentAt = new Date();
    doc.lastError = '';
  } catch (err) {
    doc.status = 'failed';
    doc.lastError = String(err.message || err).slice(0, 500);
    doc._errCode = err.code; // ✅ NEW (plain property, not saved to DB)
    console.error('[supplier-invoice] email failed:', doc._id, doc.lastError);
    console.error('[supplier-invoice] SMTP error code:', err.code, '| response:', err.response); // ✅ NEW
  }
  await doc.save();
  return doc;
};

// ✅ NEW: ONE email with ALL files attached (used by the multi-file route)
const sendBatchMail = async (docs) => {
  const items = docs.map((d) => ({
    doc: d,
    filePath: path.join(UPLOAD_DIR, d.storedName),
    name: path.basename(d.originalName).replace(/[^\w.\- ]/g, '_'),
  }));
  items.forEach((i) => {
    if (!fs.existsSync(i.filePath)) throw new Error('Stored invoice file not found: ' + i.name);
  });

  const to = String(process.env.INVOICE_RECIPIENT_EMAIL || '').trim();
  if (!EMAIL_RE.test(to)) throw Object.assign(new Error('INVOICE_RECIPIENT_EMAIL missing/invalid'), { code: 'EENVELOPE' });

  const subject = `New Supplier Invoices Received (${items.length})`;
  const text =
`Dear Team,

${items.length} invoice documents have been uploaded by a supplier.

Supplier Email: ${docs[0].supplierEmail}

Files:
${items.map((i, n) => `${n + 1}. ${i.name}`).join('\n')}

Please find the invoice documents attached.

Regards,
Supplier Invoice Portal`;

  // ✅ NEW: Gmail API path (preferred when GMAIL_REFRESH_TOKEN is set)
  if (gmailEnabled()) {
    return sendViaGmail({
      to,
      subject,
      text,
      attachments: items.map((i) => ({ filename: i.name, path: i.filePath, contentType: i.doc.mimeType })),
    });
  }

  // Brevo HTTPS API (works on Render free tier)
  if (process.env.BREVO_API_KEY) {
    let r;
    try {
      r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: process.env.INVOICE_MAIL_FROM, name: 'Supplier Invoice Portal' },
          to: [{ email: to }],
          subject,
          textContent: text,
          attachment: items.map((i) => ({ name: i.name, content: fs.readFileSync(i.filePath).toString('base64') })),
        }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw Object.assign(new Error('Brevo unreachable: ' + e.message), { code: 'ECONNECTION' });
    }
    const body = await r.text();
    console.log('[supplier-invoice] Brevo (batch):', r.status, body);
    if (!r.ok) throw Object.assign(new Error(`Brevo ${r.status}: ${body}`.slice(0, 400)), { code: r.status === 401 || r.status === 403 ? 'EAUTH' : r.status === 400 ? 'EENVELOPE' : 'EAPI' });
    return JSON.parse(body).messageId;
  }

  // SMTP fallback
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS)
    throw Object.assign(new Error('SMTP env vars missing'), { code: 'ECONFIG' });
  const info = await getTransporter().sendMail({
    from: process.env.INVOICE_MAIL_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    attachments: items.map((i) => ({ filename: i.name, path: i.filePath, contentType: i.doc.mimeType })),
  });
  console.log('[supplier-invoice] SMTP (batch):', info.response, '| accepted:', info.accepted, '| rejected:', info.rejected);
  if (!info.accepted || !info.accepted.length || (info.rejected && info.rejected.length))
    throw Object.assign(new Error('SMTP rejected the recipient'), { code: 'EENVELOPE' });
  return info.messageId;
};

// ✅ NEW: sends one batch email and marks every record in it sent / failed together
const trySendBatch = async (docs) => {
  docs.forEach((d) => { d.attempts += 1; });
  let result = { ok: false, code: undefined };
  try {
    const messageId = await sendBatchMail(docs);
    docs.forEach((d) => {
      d.messageId = messageId;
      d.status = 'sent';
      d.sentAt = new Date();
      d.lastError = '';
    });
    result = { ok: true };
  } catch (err) {
    const msg = String(err.message || err).slice(0, 500);
    docs.forEach((d) => { d.status = 'failed'; d.lastError = msg; });
    console.error('[supplier-invoice] batch email failed:', msg, '| code:', err.code, '| response:', err.response);
    result = { ok: false, code: err.code };
  }
  await Promise.all(docs.map((d) => d.save()));
  return result;
};

// ---------- PUBLIC: supplier submit ----------
router.post('/', (req, res) => {
  upload.single('invoice')(req, res, async (uploadErr) => {
    const file = req.file;
    const discard = () => file && fs.unlink(file.path, () => {});

    if (uploadErr) {
      return res.status(400).json({
        message: uploadErr.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 10 MB)' : uploadErr.message,
      });
    }

    const email = String(req.body.supplierEmail || '').trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      discard();
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }
    if (!file) return res.status(400).json({ message: 'Please upload an invoice document' });
    if (!hasValidSignature(file.path)) {
      discard();
      return res.status(400).json({ message: 'Invalid or corrupted file' });
    }

    try {
      const doc = await SupplierInvoice.create({
        supplierEmail: email,
        originalName: file.originalname,
        storedName: file.filename,
        mimeType: file.mimetype,
        size: file.size,
      });

      // ✅ NEW: wait for the SMTP result before replying (replaces the early 201 + background send)
      const sent = await trySend(doc);
      if (sent.status !== 'sent') {
        const c = sent._errCode;
        const msg =
          c === 'ECONFIG' ? 'Email service is not configured. Please contact the accounts team.' : // ✅ NEW
          c === 'EAUTH' ? 'Email service login failed. Please contact the accounts team.' :
          c === 'EENVELOPE' ? 'The accounts email address was rejected. Please contact the accounts team.' :
          ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS'].includes(c) ? 'Could not reach the email server. Please try again later.' :
          'Invoice could not be emailed. Please try again later.';
        return res.status(502).json({ message: msg });
      }
      res.status(201).json({ message: 'Invoice sent' });
    } catch (err) {
      console.error('[supplier-invoice] save failed:', err);
      res.status(500).json({ message: 'Something went wrong. Please try again.' });
    }
  });
});

// ✅ NEW: PUBLIC multi-file submit
router.post('/multiple', (req, res) => {
  uploadMany.array('invoices', 10)(req, res, async (uploadErr) => {
    const files = req.files || [];
    const discardAll = () => files.forEach((f) => fs.unlink(f.path, () => {}));

    if (uploadErr) {
      discardAll();
      return res.status(400).json({
        message:
          uploadErr.code === 'LIMIT_FILE_SIZE' ? 'A file is too large (max 10 MB each)' :
          uploadErr.code === 'LIMIT_UNEXPECTED_FILE' ? 'You can upload up to 10 files at once' :
          uploadErr.message,
      });
    }

    const email = String(req.body.supplierEmail || '').trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      discardAll();
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }
    if (!files.length) return res.status(400).json({ message: 'Please upload at least one invoice document' });
    if (files.some((f) => !hasValidSignature(f.path))) {
      discardAll();
      return res.status(400).json({ message: 'One or more files are invalid or corrupted' });
    }
    // ✅ NEW: combined size cap (provider limit is ~20 MB per email, base64 adds ~33%)
    if (files.reduce((sum, f) => sum + f.size, 0) > 15 * 1024 * 1024) {
      discardAll();
      return res.status(400).json({ message: 'Total size of all files must be 15 MB or less. Send fewer files at once.' });
    }

    const mailErrMsg = (c) =>
      c === 'ECONFIG' ? 'Email service is not configured. Please contact the accounts team.' : // ✅ NEW
      c === 'EAUTH' ? 'Email service login failed. Please contact the accounts team.' :
      c === 'EENVELOPE' ? 'The accounts email address was rejected. Please contact the accounts team.' :
      ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS'].includes(c) ? 'Could not reach the email server. Please try again later.' :
      'Invoices could not be emailed. Please try again later.';

    try {
      // ✅ CHANGED: one record per file, but ONE email with all attachments
      const docs = [];
      for (const file of files) {
        docs.push(await SupplierInvoice.create({
          supplierEmail: email,
          originalName: file.originalname,
          storedName: file.filename,
          mimeType: file.mimetype,
          size: file.size,
        }));
      }
      const sent = await trySendBatch(docs);
      if (!sent.ok) return res.status(502).json({ message: mailErrMsg(sent.code) });
      res.status(201).json({ message: 'Invoices sent', sent: docs.length });
    } catch (err) {
      console.error('[supplier-invoice] multi save failed:', err);
      res.status(500).json({ message: 'Something went wrong. Please try again.' });
    }
  });
});

// ---------- ADMIN: list + retry ----------
router.get('/admin/list', protect, adminOnly, async (req, res) => {
  const items = await SupplierInvoice.find().sort({ createdAt: -1 }).limit(200).select('-storedName');
  res.json(items);
});

router.post('/admin/:id/retry', protect, adminOnly, async (req, res) => {
  const doc = await SupplierInvoice.findById(req.params.id);
  if (!doc) return res.status(404).json({ message: 'Not found' });
  if (doc.status === 'sent') return res.status(409).json({ message: 'Already sent' });
  await trySend(doc);
  res.json({ status: doc.status, lastError: doc.lastError });
});

module.exports = router;
