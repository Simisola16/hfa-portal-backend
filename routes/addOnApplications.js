import express from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import AddOnApplication from '../models/AddOnApplication.js';
import Certificate from '../models/Certificate.js';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import ApplicationLogsheet from '../models/ApplicationLogsheet.js';
import Product from '../models/Product.js';
import { authenticateToken, requireAdmin, requireSchemeManager, requireFoodTechManager, requireFoodTech, requireFoodTechOrManager, requireFoodTechManagerOrAdmin, requireStaff, isStaffUser } from '../middleware/auth.js';
import { createNotification } from '../lib/notifications.js';
import { emitAddOnUpdate } from '../lib/socket.js';
import { generateCertificate } from '../services/certificateGenerator.js';
import { uploadToS3, generateS3Key, getS3PathFromKey } from '../lib/s3.js';
import { generateHfaId } from '../lib/idGenerator.js';
import dotenv from 'dotenv';
import { getClientUrl, getAdminUrl, resolveCertificateUrl } from '../lib/urls.js';
import { getSuperadminEmails, sendEmail, emailFrom } from '../lib/mailer.js';
import { getAddOnEligibility, ADDON_BLOCKED_MESSAGE } from '../lib/addOnEligibility.js';

dotenv.config();

const router = express.Router();

// File upload middleware (for enabling form / client form response / reference attachments)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

// ─── Email helpers ────────────────────────────────────────────────────────────

/**
 * Send a stage-transition email to the Contact Person email on the application.
 * Failures are swallowed (logged only) so they never block the status update.
 */
async function sendContactEmail({ contactEmail, contactName, subject, bodyHtml }) {
  if (!contactEmail) return;
  try {
    await sendEmail({
      to: contactEmail,
      subject,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:32px;background:#f9fafb;border-radius:12px">
          <div style="background:linear-gradient(135deg,#0e7490,#0891b2);border-radius:8px 8px 0 0;padding:20px 24px;color:white">
            <h2 style="margin:0;font-size:20px;font-weight:800">Halal Food Authority</h2>
            <p style="margin:4px 0 0;font-size:13px;opacity:0.9">Add-on Product Application Update</p>
          </div>
          <div style="padding:24px;background:white;border-radius:0 0 8px 8px">
            <p style="margin-top:0;font-size:14px;color:#334155">Dear ${contactName || 'Applicant'},</p>
            ${bodyHtml}
            <p style="margin-top:24px;font-size:12px;color:#94a3b8">Please log in to the HFA Client Portal to view your application and take any required action.</p>
            <p style="font-size:12px;color:#64748b">— Halal Food Authority</p>
          </div>
        </div>
      `
    });
  } catch (err) {
    console.error(`[AddOn] Failed to send email to ${contactEmail}:`, err.message);
  }
}

/**
 * Push a status history entry and notify admin users.
 */
async function pushHistory(app, status, note, changedBy, userObj = null) {
  if (!Array.isArray(app.statusHistory)) {
    app.statusHistory = [];
  }
  let changedByName = '';
  let changedByRole = '';
  if (userObj) {
    changedByName = userObj.full_name || userObj.name || userObj.company_name || userObj.username || userObj.email || '';
    changedByRole = userObj.role || '';
  }
  if (!changedByName && changedBy && mongoose.Types.ObjectId.isValid(changedBy)) {
    try {
      const adminDoc = await Admin.findById(changedBy).select('full_name role email username').lean();
      if (adminDoc) {
        changedByName = adminDoc.full_name || adminDoc.username || adminDoc.email || '';
        changedByRole = adminDoc.role || '';
      } else {
        const userDoc = await User.findById(changedBy).select('full_name company_name email role').lean();
        if (userDoc) {
          changedByName = userDoc.company_name || userDoc.full_name || userDoc.email || '';
          changedByRole = userDoc.role || 'client';
        }
      }
    } catch (e) {
      // ignore
    }
  }
  app.statusHistory.push({
    status,
    changedAt: new Date(),
    changedBy,
    changedByName,
    changedByRole,
    note
  });
}

async function notifyAdmins(title, body) {
  try {
    const admins = await Admin.find({}).lean();
    for (const a of admins) {
      await createNotification(a._id, title, body, 'info', '/addon-applications');
    }
  } catch (err) {
    console.error('[AddOn] Failed to notify admins:', err.message);
  }
}

async function resolveAddOnContext(appDocOrId) {
  const id = appDocOrId?._id || appDocOrId;
  const populatedApp = await AddOnApplication.findById(id)
    .populate('client_id', 'company_name full_name email phone address')
    .populate('site_id', 'name est_name trading_name address address_1 city postcode country')
    .populate('certificate_id', 'certificate_number site_name company_name site_id')
    .populate('application_id', 'application_number establishment_name site_name company_name manufacturer_name')
    .populate('assigned_food_techs', 'full_name email phone')
    .populate('assigned_food_tech', 'full_name email phone');

  const a = populatedApp || appDocOrId || {};
  const companyName = (
    a.client_id?.company_name ||
    a.certificate_id?.company_name ||
    a.application_id?.company_name ||
    a.application_id?.establishment_name ||
    a.site_id?.est_name ||
    a.client_id?.full_name ||
    a.contact_name ||
    'Client Company'
  ).trim();

  let siteName = (
    a.site_id?.name ||
    a.site_id?.est_name ||
    a.site_id?.trading_name ||
    a.certificate_id?.site_name ||
    a.application_id?.site_name ||
    a.application_id?.establishment_name ||
    ''
  ).trim();

  if (!siteName && a.client_id) {
    try {
      const Site = mongoose.model('Site');
      const clientIdStr = String(a.client_id._id || a.client_id);
      const firstSite = await Site.findOne({
        $or: [
          { client_id: clientIdStr },
          ...(mongoose.Types.ObjectId.isValid(clientIdStr) ? [{ client_id: new mongoose.Types.ObjectId(clientIdStr) }] : [])
        ]
      }).select('name est_name trading_name').lean();
      if (firstSite) {
        siteName = (firstSite.name || firstSite.est_name || firstSite.trading_name || '').trim();
      }
    } catch (_) {}
  }
  if (!siteName) siteName = companyName || 'Main Manufacturing Site';

  const appRef = a.application_number || a.application_id?.application_number || `ADDON-${String(a._id || '').slice(-6).toUpperCase()}`;
  const certNo = a.certificate_id?.certificate_number || '—';

  const rawType = String(a.addon_type || '').toLowerCase();
  const appNumUpper = String(appRef).toUpperCase();
  const isRemove = rawType === 'remove_product' || appNumUpper.includes('-RP-') || appNumUpper.includes('-RM-');
  const isIngredients = rawType === 'change_ingredients' || appNumUpper.includes('-CI-');
  const isSupplier = rawType === 'change_supplier' || rawType === 'change_supplier_manufacturer' || appNumUpper.includes('-CS-');

  const requestTypeLabel = isRemove
    ? 'Remove Product'
    : isIngredients
    ? 'Ingredients Update'
    : isSupplier
    ? 'Supplier/Manufacturer Update'
    : 'Add-on Product';

  const processingPath = isRemove
    ? `/addon-applications/${a._id}/processing-remove`
    : isIngredients
    ? `/addon-applications/${a._id}/processing-ingredients`
    : isSupplier
    ? `/addon-applications/${a._id}/processing-supplier`
    : `/addon-applications/${a._id}/processing`;

  const productsList = Array.isArray(a.products) && a.products.length > 0
    ? a.products.map(p => `${p.name || 'Product'}${p.code ? ` (${p.code})` : ''}`).join(', ')
    : '—';

  return {
    populatedApp: a,
    companyName,
    siteName,
    appRef,
    certNo,
    requestTypeLabel,
    processingPath,
    productsList,
    productCount: Array.isArray(a.products) ? a.products.length : 0
  };
}

async function notifyAssignedFoodTechs(appDocOrId, { subject, heading, messageHtml }) {
  try {
    const ctx = await resolveAddOnContext(appDocOrId);
    const a = ctx.populatedApp;
    const adminBaseUrl = getAdminUrl();
    const actionUrl = `${adminBaseUrl}${ctx.processingPath}`;

    const recipientsMap = new Map();
    if (Array.isArray(a.assigned_food_techs)) {
      for (const ft of a.assigned_food_techs) {
        if (ft && ft.email) {
          recipientsMap.set(ft.email.toLowerCase().trim(), {
            email: ft.email.trim(),
            name: ft.full_name || ft.email,
            id: ft._id
          });
        }
      }
    }
    if (a.assigned_food_tech && a.assigned_food_tech.email) {
      const em = a.assigned_food_tech.email.toLowerCase().trim();
      if (!recipientsMap.has(em)) {
        recipientsMap.set(em, {
          email: a.assigned_food_tech.email.trim(),
          name: a.assigned_food_tech.full_name || a.assigned_food_tech.email,
          id: a.assigned_food_tech._id
        });
      }
    }
    if (a.assigned_ft_custom?.email) {
      const em = a.assigned_ft_custom.email.toLowerCase().trim();
      if (!recipientsMap.has(em)) {
        recipientsMap.set(em, {
          email: a.assigned_ft_custom.email.trim(),
          name: a.assigned_ft_custom.name || 'Food Technologies Specialist',
          id: null
        });
      }
    }

    for (const r of recipientsMap.values()) {
      if (r.id) {
        try {
          await createNotification(
            r.id,
            heading || subject,
            `${ctx.companyName} (${ctx.siteName}) — ${ctx.appRef}`,
            'info',
            ctx.processingPath
          );
        } catch (_) {}
      }
      await sendContactEmail({
        contactEmail: r.email,
        contactName: r.name,
        subject: `${subject} — ${ctx.companyName} (${ctx.siteName})`,
        bodyHtml: `
          ${messageHtml}
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px 18px;margin:18px 0">
            <div style="font-size:11px;font-weight:800;text-transform:uppercase;color:#0e7490;letter-spacing:0.05em;margin-bottom:10px">Application &amp; Facility Details</div>
            <table style="width:100%;border-collapse:collapse;font-size:13px;color:#1e293b">
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700;width:40%">Company Name:</td>
                <td style="padding:5px 0;font-weight:800;color:#0f172a">${ctx.companyName}</td>
              </tr>
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700">Manufacturing Site:</td>
                <td style="padding:5px 0;font-weight:700;color:#0f172a">${ctx.siteName}</td>
              </tr>
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700">Application Ref:</td>
                <td style="padding:5px 0;font-weight:700;color:#0e7490">${ctx.appRef}</td>
              </tr>
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700">Request Type:</td>
                <td style="padding:5px 0;font-weight:600">${ctx.requestTypeLabel}</td>
              </tr>
              ${ctx.certNo && ctx.certNo !== '—' ? `
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700">Certificate No:</td>
                <td style="padding:5px 0;font-weight:600">${ctx.certNo}</td>
              </tr>` : ''}
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700;vertical-align:top">Products (${ctx.productCount}):</td>
                <td style="padding:5px 0;font-weight:600">${ctx.productsList}</td>
              </tr>
              <tr>
                <td style="padding:5px 0;color:#64748b;font-weight:700">Contact Person:</td>
                <td style="padding:5px 0">${a.contact_name || '—'}${a.contact_email ? ` (${a.contact_email})` : ''}</td>
              </tr>
            </table>
          </div>
          <div style="margin-top:20px;text-align:center">
            <a href="${actionUrl}" style="display:inline-block;padding:12px 24px;background:#0e7490;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:13.5px">
              Open Application in Admin Portal &rarr;
            </a>
          </div>
        `
      });
    }
  } catch (err) {
    console.error('[AddOn] Failed to notify assigned FTs:', err.message);
  }
}

// ─── Regenerate Certificate PDF helper ────────────────────────────────────────

async function regenerateCertPdf(certificate) {
  try {
    if (certificate.is_custom_upload) {
      console.log(`[AddOn] Skipping certificate regeneration for ${certificate.certificate_number} because it is an admin-uploaded custom certificate.`);
      return;
    }
    const { default: Application } = await import('../models/Application.js');
    const application = await Application.findById(certificate.application_id);
    const client = await User.findById(certificate.client_id);

    const productsList = (Array.isArray(certificate.product_details) && certificate.product_details.length > 0)
      ? certificate.product_details.map((p, idx) => ({
        code: p.code || `GEN-${String(idx + 1).padStart(2, '0')}`,
        name: typeof p === 'string' ? p : (p.name || p.title || ''),
        description: typeof p === 'object' ? (p.description || '') : ''
      }))
      : (certificate.products_covered || []).map((p, idx) => ({
        code: typeof p === 'object' && p.code ? p.code : `GEN-${String(idx + 1).padStart(2, '0')}`,
        name: typeof p === 'string' ? p : (p.name || '')
      }));

    const certData = {
      businessName: client ? (client.company_name || client.full_name || '') : (application?.establishment_name || ''),
      businessAddress: application?.establishment_address || '',
      manufacturerAddress: application?.manufacturer_address || '',
      certificateNumber: certificate.certificate_number,
      certificateType: certificate.certificate_type || 'HFA Scheme',
      scopeOfCertification: application?.scope || certificate.scope || '',
      productCategory: certificate.product_category || certificate.scope || '',
      productCategories: productsList,
      products: productsList,
      productTableColumns: certificate.product_table_columns || 1,
      issueDate: certificate.issue_date || new Date(),
      expiryDate: certificate.expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
    };

    const filename = `${certificate.certificate_number}.pdf`;
    const s3Key = generateS3Key('certificates', filename);
    const certPath = getS3PathFromKey(s3Key);
    certData.certificate_url = resolveCertificateUrl(certPath);

    const pdfBuffer = await generateCertificate(certData);
    const certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);
    certificate.certificate_url = certificate_url;
    await certificate.save();
    console.log(`[AddOn] Regenerated certificate PDF: ${certificate.certificate_number}`);
  } catch (err) {
    console.error('[AddOn] Failed to regenerate certificate PDF:', err);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// ─── POST /api/add-on-applications ───────────────────────────────────────────
// Client submits a new multi-product add-on application (supporting files, addon_type)
router.post('/', authenticateToken, upload.any(), async (req, res) => {
  try {
    let { certificate_id, application_id, site_id, contact_name, contact_email, contact_phone, message, products, addon_type } = req.body;

    if (typeof products === 'string') {
      try {
        products = JSON.parse(products);
      } catch (e) {
        return res.status(400).json({ error: 'Invalid products JSON format.' });
      }
    }

    const resolvedAddonType = ['add_product', 'remove_product', 'change_ingredients', 'change_supplier'].includes(addon_type)
      ? addon_type
      : 'add_product';

    // ── Eligibility gate: Add-on is only allowed for sites that completed their certification application ──
    if (!isStaffUser(req.user, req.userModelType)) {
      const companyIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
      const elig = await getAddOnEligibility(companyIds);
      let allowed = false;

      if (site_id) allowed = elig.eligibleSiteIds.includes(String(site_id));

      if (!allowed && certificate_id && mongoose.isValidObjectId(String(certificate_id))) {
        const issuedCert = await Certificate.findOne({
          _id: certificate_id,
          client_id: { $in: companyIds.map(String) },
          status: { $nin: ['under_review', 'draft'] }
        }).select('site_id').lean();
        allowed = Boolean(issuedCert) && (!site_id || !issuedCert.site_id || String(issuedCert.site_id) === String(site_id));
      }

      if (!site_id && !certificate_id) allowed = elig.hasAnyEligible;

      if (!allowed) {
        return res.status(403).json({ error: ADDON_BLOCKED_MESSAGE, code: 'ADDON_NOT_ELIGIBLE' });
      }
    }

    let targetCertId = certificate_id;
    if (certificate_id) {
      const allowedClientIds = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
      const activeCerts = await Certificate.find({
        client_id: { $in: allowedClientIds },
        status: 'active',
        expiry_date: { $gte: new Date() }
      });
      const cert = activeCerts.find(c => c._id.toString() === certificate_id);
      if (!cert) {
        console.warn(`[AddOn] Certificate ${certificate_id} not found among active certs for user ${req.user._id}`);
      }
    }

    // Validate required fields
    if (!contact_name?.trim()) return res.status(400).json({ error: 'Contact Person Name is required.' });
    if (!contact_phone?.trim()) return res.status(400).json({ error: 'Contact Person Phone Number is required.' });
    if (!contact_email?.trim()) return res.status(400).json({ error: 'Contact Person Email is required.' });
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'At least one product entry is required.' });
    }
    for (const p of products) {
      if (!p.name?.trim()) return res.status(400).json({ error: 'Each product must have a name.' });
      if (!p.type) return res.status(400).json({ error: 'Each product must have a type selected.' });
    }

    const resolvedContactName = contact_name?.trim() || req.user?.full_name || req.user?.company_name || '';

    // Upload any attached supporting documents to S3
    const supporting_documents = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        try {
          const s3Key = generateS3Key('addon-applications/supporting-docs', file.originalname);
          const file_url = await uploadToS3(file.buffer, file.originalname, file.mimetype, 'addon-applications', s3Key);
          supporting_documents.push({
            file_name: file.originalname,
            file_url,
            file_size: file.size,
            uploaded_at: new Date()
          });
        } catch (uploadErr) {
          console.error('[AddOn] Failed to upload supporting doc to S3:', uploadErr.message);
        }
      }
    }

    const newApp = new AddOnApplication({
      client_id: req.user.parent_client_id || req.user._id,
      certificate_id: targetCertId || undefined,
      application_id: application_id || undefined,
      site_id: site_id || undefined,
      contact_name: resolvedContactName,
      contact_email,
      contact_phone,
      message,
      addon_type: resolvedAddonType,
      supporting_documents,
      products,
      status: 'submitted',
      created_at: new Date(),
      submission_date: new Date(),
      statusHistory: [{
        status: 'submitted',
        changedAt: new Date(),
        changedBy: req.user._id,
        changedByName: req.user?.company_name || req.user?.full_name || resolvedContactName || 'Client',
        changedByRole: 'client',
        note: `Add-on application (${resolvedAddonType}) submitted with ${products.length} product(s) and ${supporting_documents.length} document(s).`
      }]
    });

    const data = await newApp.save();
    emitAddOnUpdate(data, 'created');

    const typeTitle = resolvedAddonType === 'remove_product'
      ? 'Remove Product Request'
      : resolvedAddonType === 'change_ingredients'
      ? 'Ingredients Update Request'
      : resolvedAddonType === 'change_supplier'
      ? 'Supplier/Manufacturer Update Request'
      : 'Add-on Product Application';

    // Notify admins
    await notifyAdmins(
      `New ${typeTitle} 📄`,
      `${req.user.company_name || req.user.full_name} submitted a new ${typeTitle.toLowerCase()} with ${products.length} product(s).`
    );

    // Email Contact Person
    await sendContactEmail({
      contactEmail: contact_email,
      contactName: resolvedContactName || 'Client',
      subject: `✅ HFA ${typeTitle} Submitted`,
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your ${typeTitle.toLowerCase()} has been successfully submitted and is now <strong>under review</strong> by the HFA team.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          <strong>Products submitted: ${products.length}</strong>
        </p>
        ${supporting_documents.length > 0 ? `<p style="font-size:14px;color:#334155;line-height:1.6"><strong>Attached documents: ${supporting_documents.length}</strong></p>` : ''}
        <p style="font-size:14px;color:#334155;line-height:1.6">We will notify you at this email address at every stage of the process.</p>
      `
    });

    res.status(201).json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/add-on-applications/eligibility ────────────────────────────────
// Tells the client portal which sites may submit Add-on requests (certification application completed)
router.get('/eligibility', authenticateToken, async (req, res) => {
  try {
    const companyIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
    const elig = await getAddOnEligibility(companyIds);
    res.json({ data: { ...elig, message: ADDON_BLOCKED_MESSAGE } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/add-on-applications ────────────────────────────────────────────
router.get('/', authenticateToken, async (req, res) => {
  try {
    let query = {};
    if (req.user.role === 'client') {
      const allowed = [req.user._id];
      if (req.user.parent_client_id) allowed.push(req.user.parent_client_id);
      query.client_id = { $in: allowed };
    }

    const data = await AddOnApplication.find(query)
      .populate('client_id', 'company_name full_name email phone')
      .populate('certificate_id', 'certificate_number products_covered')
      .populate('application_id', 'application_number establishment_name site_name scope status')
      .populate('site_id', 'name address city')
      .populate('assigned_food_tech', 'full_name email phone')
      .populate('assigned_food_techs', 'full_name email phone')
      .populate('statusHistory.changedBy', 'full_name username email role')
      .sort({ created_at: -1, submission_date: -1, createdAt: -1, _id: -1 });

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/add-on-applications/:id ────────────────────────────────────────
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Add-on application not found' });
    }
    const app = await AddOnApplication.findById(req.params.id)
      .populate('client_id', 'company_name full_name email phone address')
      .populate('certificate_id', 'certificate_number products_covered')
      .populate('application_id', 'application_number establishment_name site_name scope status manufacturer_name manufacturer_address')
      .populate('site_id', 'name address city postal_code country')
      .populate('assigned_food_tech', 'full_name email phone')
      .populate('assigned_food_techs', 'full_name email phone')
      .populate('statusHistory.changedBy', 'full_name username email role')
      .populate('logsheet_id');

    if (app && Array.isArray(app.statusHistory)) {
      for (const h of app.statusHistory) {
        if (!h.changedByName) {
          if (h.changedBy && typeof h.changedBy === 'object') {
            h.changedByName = h.changedBy.full_name || h.changedBy.name || h.changedBy.username || h.changedBy.email || '';
            h.changedByRole = h.changedBy.role || '';
          } else if (h.status === 'submitted') {
            h.changedByName = app.client_id?.company_name || app.client_id?.full_name || app.contact_name || 'Client';
            h.changedByRole = 'client';
          }
        }
      }
    }

    res.json({ data: app });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/review ─────────────────────────────────
// Food Tech & FT Manager: Accept Or Reject
router.put('/:id/review', authenticateToken, requireFoodTechOrManager, async (req, res) => {
  try {
    const { decision, rejection_reason, notes } = req.body;
    if (!['accepted', 'rejected', 'on_hold'].includes(decision)) {
      return res.status(400).json({ error: 'Decision must be "accepted", "rejected", or "on_hold".' });
    }
    if (decision === 'rejected' && !rejection_reason?.trim()) {
      return res.status(400).json({ error: 'Rejection reason is required.' });
    }

    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });
    if (!['submitted', 'on_hold'].includes(app.status)) {
      return res.status(400).json({ error: 'This application has already been reviewed or accepted.' });
    }

    app.status = decision;
    if (rejection_reason) app.rejection_reason = rejection_reason;
    if (notes) app.notes = notes;
    const historyNote = decision === 'rejected' 
      ? `Rejected: ${rejection_reason}` 
      : decision === 'on_hold' 
      ? `Application placed on hold: ${notes || 'Under review'}` 
      : 'Application accepted by admin.';
    await pushHistory(app, decision, historyNote, req.user._id);

    const data = await app.save();
    emitAddOnUpdate(data, 'reviewed');

    const isAccepted = decision === 'accepted';
    const isOnHold = decision === 'on_hold';

    // Notify client
    const client = await User.findById(app.client_id);
    if (client) {
      await createNotification(
        client._id,
        isAccepted ? 'Add-on Application Accepted 👍' : isOnHold ? 'Add-on Application On Hold ⏸️' : 'Add-on Application Rejected ❌',
        isAccepted ? 'Your add-on application has been accepted.' : isOnHold ? `Your add-on application has been placed on hold. Note: ${notes || 'Further review needed.'}` : `Your add-on application was rejected. Reason: ${rejection_reason}`,
        isAccepted ? 'success' : isOnHold ? 'warning' : 'error',
        '/addon-applications'
      );
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: isAccepted ? '✅ HFA Add-on Application Accepted' : isOnHold ? '⏸️ HFA Add-on Application On Hold' : '❌ HFA Add-on Application Rejected',
      bodyHtml: isAccepted
        ? `<p style="font-size:14px;color:#334155;line-height:1.6">Your add-on product application has been <strong>accepted</strong>. HFA will now assign a Food Technologies staff member to your application.</p>`
        : isOnHold
        ? `<p style="font-size:14px;color:#334155;line-height:1.6">Your add-on product application has been placed <strong>on hold</strong> for further review.</p>
           ${notes ? `<p style="font-size:14px;color:#475569;line-height:1.6"><strong>Note:</strong> ${notes}</p>` : ''}`
        : `<p style="font-size:14px;color:#334155;line-height:1.6">Your add-on product application has been <strong>rejected</strong>.</p>
           <p style="font-size:14px;color:#dc2626;line-height:1.6"><strong>Reason:</strong> ${rejection_reason}</p>
           <p style="font-size:14px;color:#334155;line-height:1.6">Please contact HFA if you have any questions.</p>`
    });

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/assign-ft ──────────────────────────────
// FT Manager ONLY: Assign one or more FT staff and/or typed custom FT details
router.put('/:id/assign-ft', authenticateToken, requireFoodTechManager, async (req, res) => {
  try {
    // Accept single ID string OR array of IDs (any naming convention)
    const rawIds = req.body.assigned_food_techs || req.body.assigned_food_tech || req.body.food_tech_ids || req.body.food_tech_id;
    const ftIds = (Array.isArray(rawIds) ? rawIds : [rawIds].filter(Boolean)).filter(id => id && mongoose.Types.ObjectId.isValid(id));
    const customFtName = (req.body.custom_ft_name || req.body.custom_ft?.name || req.body.assigned_ft_details || '').trim();
    const customFtEmail = (req.body.custom_ft_email || req.body.custom_ft?.email || '').trim();
    const customFtNotes = (req.body.custom_ft_notes || req.body.custom_ft?.notes || '').trim();
    const customFtDetails = (req.body.assigned_ft_details || customFtName || '').trim();

    if (ftIds.length === 0 && !customFtName && !customFtDetails) {
      return res.status(400).json({ error: 'Please select at least one FT staff member or enter FT staff details.' });
    }

    // Validate selected system IDs are food_tech users if any provided
    let ftUsers = [];
    if (ftIds.length > 0) {
      ftUsers = await Admin.find({ _id: { $in: ftIds } });
    }

    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });
    if (!['accepted', 'ft_assigned'].includes(app.status)) {
      return res.status(400).json({ error: 'Application must be in accepted or ft_assigned status to (re-)assign FT.' });
    }

    // Set the new list (replace, not append) — admin manages the full list
    app.assigned_food_techs = ftIds;
    app.assigned_food_tech = ftIds[0] || null;

    if (customFtName || customFtDetails) {
      app.assigned_ft_details = customFtDetails || customFtName;
      app.assigned_ft_custom = {
        name: customFtName,
        email: customFtEmail,
        notes: customFtNotes
      };
    } else {
      app.assigned_ft_details = undefined;
      app.assigned_ft_custom = undefined;
    }

    app.status = 'ft_assigned';

    const ftLabels = [
      ...ftUsers.map(u => u.full_name || u.email),
      customFtName ? `${customFtName}${customFtEmail ? ` (${customFtEmail})` : ''}` : null
    ].filter(Boolean);

    await pushHistory(app, 'ft_assigned', `FT assigned: ${ftLabels.join(', ') || 'FT Staff'}`, req.user._id);

    const data = await app.save();
    emitAddOnUpdate(data, 'ft_assigned');

    // Notify each newly assigned FT user and/or custom FT email with full Company Name & Manufacturing Site details
    await notifyAssignedFoodTechs(data, {
      subject: '🔍 New Add-on Application FT Assignment',
      heading: 'New Add-on Application Assigned 🔍',
      messageHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          You have been assigned as a <strong>Food Technologies Specialist</strong> for the Add-on Application below. Please log in to the HFA Admin Portal to review the product details and proceed with evaluation.
        </p>
        ${customFtNotes ? `<p style="font-size:13px;color:#475569;background:#fffbeb;border:1px solid #fde68a;padding:10px 14px;border-radius:8px;margin:12px 0"><strong>Assignment Notes:</strong> ${customFtNotes}</p>` : ''}
      `
    });

    // Notify client contact person
    const ctx = await resolveAddOnContext(data);
    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: `👷 HFA: Food Technologies Staff Assigned — ${ctx.companyName} (${ctx.siteName})`,
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Food Technologies staff (<strong>${ftLabels.join(', ')}</strong>) have been assigned to your ${ctx.requestTypeLabel.toLowerCase()} request for <strong>${ctx.companyName}</strong> (Site: <strong>${ctx.siteName}</strong>).
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The team is now reviewing your product request. You will be notified as your application progresses.
        </p>
      `
    });

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/enable-form ────────────────────────────
// FT Manager / FT: Enable or Save Draft Product Approval Form (upload PDF or write text)
router.put('/:id/enable-form', authenticateToken, requireFoodTech, upload.any(), async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });
    if (!['ft_assigned', 'product_approval_form_enabled', 'all_forms_received', 'logsheet_created', 'waiting_sharia_signature'].includes(app.status)) {
      return res.status(400).json({ error: 'Cannot edit or enable Product Approval Form in current status.' });
    }

    const { form_text, is_draft } = req.body;
    const isDraftBool = is_draft === 'true' || is_draft === true;
    let form_file_url = app.product_approval_form?.form_file_url || null;

    const uploadedFile = req.file || (req.files && req.files.length > 0 ? req.files[0] : null);
    if (uploadedFile) {
      form_file_url = await uploadToS3(uploadedFile.buffer, uploadedFile.originalname, uploadedFile.mimetype, 'addon');
    }

    let form_text_val = form_text !== undefined ? form_text.trim() : (app.product_approval_form?.form_text || '');
    if (!form_text_val && !form_file_url && !isDraftBool) {
      form_text_val = 'Please complete and submit the Product Approval Form for each product.';
    }

    app.product_approval_form = {
      ...app.product_approval_form,
      form_file_url: form_file_url || app.product_approval_form?.form_file_url,
      form_text: form_text_val,
      is_draft: isDraftBool
    };

    if (isDraftBool) {
      const data = await app.save();
      return res.json({ data, message: 'Draft saved successfully.' });
    }

    app.product_approval_form.sent_at = new Date();
    app.status = 'product_approval_form_enabled';
    await pushHistory(app, 'product_approval_form_enabled', 'Request for Product Approval Form sent to client.', req.user._id);

    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'form_enabled');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'Request for Product Approval Form 📋',
          'Your Product Approval Forms are ready. Please log in to review and submit your responses.',
          'info',
          `/addon-applications/${app._id}/approval-form`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    try {
      await sendContactEmail({
        contactEmail: app.contact_email,
        contactName: app.contact_name,
        subject: '📋 HFA: Product Approval Form Enabled — Action Required',
        bodyHtml: `
          <p style="font-size:14px;color:#334155;line-height:1.6">
            Your <strong>Product Approval Form</strong> has been prepared and is now available for you to review and complete.
          </p>
          <p style="font-size:14px;color:#334155;line-height:1.6">
            Please log in to the HFA Client Portal, open your add-on application, and submit your responses for each product.
          </p>
          <p style="font-size:14px;color:#dc2626;font-weight:700;line-height:1.6">
            ⚠️ Action Required: Your application cannot progress until you submit responses for all products.
          </p>
        `
      });
    } catch (e) {
      console.warn('[AddOn] Failed to send email:', e.message);
    }

    res.json({ data, message: 'Product Approval Form enabled and sent to client.' });
  } catch (err) {
    console.error('[AddOn] enable-form error:', err);
    res.status(500).json({ error: err.message || 'Server error enabling form' });
  }
});

// ─── PUT /api/add-on-applications/:id/save-product-response/:productIdx ──────
// Client: Save per-product response draft (file and/or text)
router.put('/:id/save-product-response/:productIdx', authenticateToken, upload.single('response_file'), async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (req.user.role === 'client') {
      const allowed = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
      if (!allowed.includes(app.client_id.toString())) {
        return res.status(403).json({ error: 'Access denied.' });
      }
    }
    if (app.status !== 'product_approval_form_enabled') {
      return res.status(400).json({ error: 'The Product Approval Form is not currently editable.' });
    }

    const idx = parseInt(req.params.productIdx, 10);
    if (isNaN(idx) || idx < 0 || idx >= (app.products?.length || 0)) {
      return res.status(400).json({ error: 'Invalid product index.' });
    }

    const { response_text, form_data } = req.body;
    let parsedFormData = {};
    if (form_data) {
      try {
        parsedFormData = typeof form_data === 'string' ? JSON.parse(form_data) : form_data;
      } catch (e) {
        console.warn('Could not parse form_data JSON:', e.message);
      }
    }
    let response_url = null;

    if (req.file) {
      response_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'addon');
    }

    if (!app.product_approval_form) {
      app.product_approval_form = { product_responses: [] };
    }
    if (!Array.isArray(app.product_approval_form.product_responses)) {
      app.product_approval_form.product_responses = [];
    }

    const product = app.products[idx];
    let respItem = app.product_approval_form.product_responses.find(r => r.product_index === idx);

    if (!respItem) {
      respItem = {
        product_index: idx,
        product_name: product.name,
        response_text: response_text?.trim() || '',
        response_url: response_url || '',
        form_data: parsedFormData,
        is_saved: true,
        saved_at: new Date()
      };
      app.product_approval_form.product_responses.push(respItem);
    } else {
      respItem.product_name = product.name;
      if (response_text !== undefined) respItem.response_text = response_text.trim();
      if (response_url) respItem.response_url = response_url;
      if (Object.keys(parsedFormData).length > 0) respItem.form_data = parsedFormData;
      respItem.is_saved = true;
      respItem.saved_at = new Date();
    }

    const data = await app.save();
    res.json({ data, message: `Response saved for product ${idx + 1}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT / POST /api/add-on-applications/:id/request-more-info ──────────────
// Admin: Request additional information / documents from the client for their product approval form
const handleRequestMoreInfoRoute = async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    const message = req.body?.message || req.body?.form_text || '';
    if (!message?.trim()) {
      return res.status(400).json({ error: 'Message detailing the requested information is required.' });
    }

    let file_url = null;
    const uploadedFile = req.file || (req.files && req.files.length > 0 ? req.files[0] : null);
    if (uploadedFile) {
      file_url = await uploadToS3(uploadedFile.buffer, uploadedFile.originalname, uploadedFile.mimetype, 'addon');
    }

    app.status = 'product_approval_form_enabled';
    if (!app.product_approval_form) app.product_approval_form = {};
    app.product_approval_form.submitted_at = null; // Re-open submission for client
    app.product_approval_form.more_info_requested = true;
    app.product_approval_form.more_info_message = message.trim();
    app.product_approval_form.more_info_requested_at = new Date();
    app.product_approval_form.form_text = message.trim();
    if (file_url) {
      app.product_approval_form.more_info_file_url = file_url;
      app.product_approval_form.form_file_url = file_url;
    }

    await pushHistory(app, 'product_approval_form_enabled', `More information requested: ${message.trim()}`, req.user?._id);

    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'more_info_requested');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'Action Required: More Information Requested 📝',
          `HFA team requested additional details on your Product Approval Form: "${message.trim().slice(0, 100)}..."`,
          'warning',
          `/addon-applications/${app._id}/approval-form`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    try {
      await sendContactEmail({
        contactEmail: app.contact_email,
        contactName: app.contact_name,
        subject: '⚠️ HFA: More Information Requested for Product Approval Form',
        bodyHtml: `
          <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #ea580c; margin-bottom: 12px;">More Information Required</h2>
            <p style="font-size:14px;color:#334155;line-height:1.6">
              The HFA Technical team reviewed your submitted Product Approval Form and has requested additional information before proceeding with certification:
            </p>
            <div style="background-color: #fff7ed; border-left: 4px solid #ea580c; padding: 14px 16px; margin: 16px 0; border-radius: 4px;">
              <p style="margin: 0; font-size: 14px; color: #9a3412; font-weight: 600; white-space: pre-wrap;">${message.trim()}</p>
            </div>
            <p style="font-size:14px;color:#334155;line-height:1.6">
              Please log in to your portal and update your product responses or upload your reply documents accordingly.
            </p>
            <div style="margin-top: 24px;">
              <a href="${getClientUrl()}/addon-applications/${app._id}/approval-form" style="display: inline-block; padding: 12px 24px; background-color: #ea580c; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 700;">
                Open Product Approval Form
              </a>
            </div>
          </div>
        `
      });
    } catch (e) {
      console.warn('[AddOn] Failed to send email:', e.message);
    }

    res.json({ data, message: 'Request for more information sent to client successfully.' });
  } catch (err) {
    console.error('[AddOn] request-more-info error:', err);
    res.status(500).json({ error: err.message || 'Server error processing request' });
  }
};

router.put('/:id/request-more-info', authenticateToken, requireStaff, upload.any(), handleRequestMoreInfoRoute);
router.post('/:id/request-more-info', authenticateToken, requireStaff, upload.any(), handleRequestMoreInfoRoute);

// ─── PUT / POST /api/add-on-applications/:id/reply-more-info ─────────────────
// Client: Submit reply message and upload supporting documents in response to Admin's Request for More Info
const handleReplyMoreInfoRoute = async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (req.user.role === 'client') {
      const allowed = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
      if (!allowed.includes(app.client_id.toString())) {
        return res.status(403).json({ error: 'Access denied.' });
      }
    }

    const reply_text = req.body?.reply_text || req.body?.message || '';
    let reply_file_url = null;

    const uploadedFile = req.file || (req.files && req.files.length > 0 ? req.files[0] : null);
    if (uploadedFile) {
      reply_file_url = await uploadToS3(uploadedFile.buffer, uploadedFile.originalname, uploadedFile.mimetype, 'addon');
    }

    if (!reply_text.trim() && !reply_file_url) {
      return res.status(400).json({ error: 'Please provide a response message or attach a supporting document.' });
    }

    if (!app.product_approval_form) app.product_approval_form = {};
    if (reply_text.trim()) {
      app.product_approval_form.client_reply_text = reply_text.trim();
    }
    if (reply_file_url) {
      app.product_approval_form.client_reply_file_url = reply_file_url;
    }
    app.product_approval_form.client_replied_at = new Date();
    app.product_approval_form.more_info_requested = false;
    app.product_approval_form.submitted_at = new Date(); // marks as submitted so Admin can review and receive!

    await pushHistory(
      app,
      'product_approval_form_enabled',
      `Client uploaded reply & supporting documents: "${reply_text.trim().slice(0, 120) || 'Attached document'}"`,
      req.user?._id
    );

    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'more_info_replied');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify admins & assigned FTs
    try {
      const ctx = await resolveAddOnContext(data);
      await notifyAdmins(
        'Client Replied to Information Request 📋',
        `Client (${ctx.companyName} — ${ctx.siteName}) responded with explanation and documents for add-on application ${ctx.appRef}.`
      );
      await notifyAssignedFoodTechs(data, {
        subject: '📋 Client Replied to Information Request',
        heading: 'Client Replied to Information Request 📋',
        messageHtml: `
          <p style="font-size:14px;color:#334155;line-height:1.6">
            The client has submitted a reply and/or uploaded supporting documents in response to the information request for this application.
          </p>
          ${reply_text.trim() ? `<div style="background:#f0fdf4;border-left:4px solid #16a34a;padding:12px 16px;margin:12px 0;border-radius:6px;font-size:13.5px;color:#14532d"><strong>Client Reply:</strong><br/>${reply_text.trim()}</div>` : ''}
        `
      });
    } catch (e) {
      console.warn('[AddOn] Failed to notify admins/FTs:', e.message);
    }

    res.json({ data, message: 'Your reply and documents have been submitted to HFA successfully.' });
  } catch (err) {
    console.error('[AddOn] reply-more-info error:', err);
    res.status(500).json({ error: err.message || 'Server error submitting reply' });
  }
};

router.put('/:id/reply-more-info', authenticateToken, upload.any(), handleReplyMoreInfoRoute);
router.post('/:id/reply-more-info', authenticateToken, upload.any(), handleReplyMoreInfoRoute);

// ─── PUT /api/add-on-applications/:id/confirm-form-received ───────────────────
// FT Manager / FT: Confirm that the Product Form responses have been received
router.put('/:id/confirm-form-received', authenticateToken, requireFoodTech, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });
    if (!['product_approval_form_enabled', 'all_forms_received'].includes(app.status)) {
      return res.status(400).json({ error: 'Cannot confirm form received in current status.' });
    }

    const productCount = app.products?.length || 0;
    const responses = app.product_approval_form?.product_responses || [];
    for (let i = 0; i < productCount; i++) {
      const resp = responses.find(r => r.product_index === i && r.is_saved);
      if (!resp) {
        return res.status(400).json({ error: `Cannot mark form as received: Product #${i + 1} (${app.products[i]?.name || ''}) has not been filled by the client yet.` });
      }
    }

    if (!app.product_approval_form) app.product_approval_form = {};
    if (!app.product_approval_form.submitted_at) {
      app.product_approval_form.submitted_at = new Date();
    }
    app.status = 'all_forms_received';
    await pushHistory(app, 'all_forms_received', 'Product Approval Form responses confirmed and marked as received by HFA admin.', req.user?._id);

    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'form_submitted');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'Product Approval Form Received ✅',
          'Your Product Approval Form responses have been reviewed and marked as received by the HFA team.',
          'success',
          `/addon-applications/${app._id}/track`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    res.json({ data, message: 'Product Form marked as Received successfully.' });
  } catch (err) {
    console.error('[AddOn] confirm-form-received error:', err);
    res.status(500).json({ error: err.message || 'Server error confirming form received' });
  }
});

// ─── PUT /api/add-on-applications/:id/all-documents-received ─────────────────
// FT / Admin: Confirms all supporting documents received (for Remove Product & Change Ingredients flows)
router.put('/:id/all-documents-received', authenticateToken, requireFoodTech, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    app.status = 'all_forms_received';
    await pushHistory(app, 'all_forms_received', 'All documents confirmed and received by HFA admin.', req.user?._id);

    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'documents_received');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'All Documents Received ✅',
          'Your supporting documents have been reviewed and accepted by the HFA team. Next step: Logsheet evaluation.',
          'success',
          `/addon-applications/${app._id}/track`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '✅ HFA: All Documents Received',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          All documents for your request have been verified and marked as <strong>All Documents Received</strong> by HFA.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your application is now proceeding to Committee Logsheet review.
        </p>
      `
    });

    res.json({ data, message: 'All documents marked as received successfully.' });
  } catch (err) {
    console.error('[AddOn] all-documents-received error:', err);
    res.status(500).json({ error: err.message || 'Server error confirming documents received' });
  }
});

// ─── POST /api/add-on-applications/:id/request-more-documents ────────────────
// FT / Admin: Request additional documents from the client with a note and optional attachment
router.post('/:id/request-more-documents', authenticateToken, requireFoodTech, upload.any(), async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    const note = req.body?.note?.trim() || req.body?.message?.trim();
    if (!note) {
      return res.status(400).json({ error: 'Please enter a note explaining what documents or details are required.' });
    }

    let attachment_url = null;
    let attachment_name = null;
    if (req.files && req.files.length > 0) {
      const file = req.files[0];
      const s3Key = generateS3Key('addon-applications/requests', file.originalname);
      attachment_url = await uploadToS3(file.buffer, file.originalname, file.mimetype, 'addon-applications', s3Key);
      attachment_name = file.originalname;
    }

    if (!Array.isArray(app.document_requests)) {
      app.document_requests = [];
    }

    app.document_requests.push({
      requested_at: new Date(),
      requested_by: req.user._id,
      note,
      attachment_url,
      attachment_name,
      status: 'pending'
    });

    await pushHistory(app, app.status, `Admin requested more documents: ${note}`, req.user._id);
    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'more_documents_requested');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'Additional Documents Requested 📋',
          `HFA has requested additional documents: "${note}". Please review and upload.`,
          'info',
          `/addon-applications/${app._id}/track`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '📋 HFA: Additional Documents Requested',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The HFA Food Technology team has reviewed your application and requested additional documents or clarifications:
        </p>
        <div style="background:#f1f5f9;border-left:4px solid #0284c7;padding:12px 16px;margin:16px 0;font-size:14px;color:#0f172a;border-radius:4px">
          ${note}
        </div>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Please log in to the HFA Client Portal to view the request and upload the required documents.
        </p>
      `
    });

    res.json({ data, message: 'Document request sent to client successfully.' });
  } catch (err) {
    console.error('[AddOn] request-more-documents error:', err);
    res.status(500).json({ error: err.message || 'Server error requesting more documents' });
  }
});

// ─── POST /api/add-on-applications/:id/reply-more-documents ──────────────────
// Client: Reply to document request with a note and multiple attachments
router.post('/:id/reply-more-documents', authenticateToken, upload.any(), async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (req.user.role === 'client') {
      const allowed = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
      if (!allowed.includes(app.client_id.toString())) {
        return res.status(403).json({ error: 'Access denied.' });
      }
    }

    const reply_note = req.body?.reply_note?.trim() || req.body?.note?.trim() || '';
    const uploadedDocs = [];

    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        try {
          const s3Key = generateS3Key('addon-applications/replies', file.originalname);
          const file_url = await uploadToS3(file.buffer, file.originalname, file.mimetype, 'addon-applications', s3Key);
          uploadedDocs.push({
            file_name: file.originalname,
            file_url,
            file_size: file.size,
            uploaded_at: new Date()
          });
        } catch (uploadErr) {
          console.error('[AddOn] Failed to upload reply doc to S3:', uploadErr.message);
        }
      }
    }

    if (!reply_note && uploadedDocs.length === 0) {
      return res.status(400).json({ error: 'Please enter a reply note or attach at least one document.' });
    }

    // Append uploaded docs to supporting_documents so they are easily accessible in one place
    if (!Array.isArray(app.supporting_documents)) {
      app.supporting_documents = [];
    }
    for (const doc of uploadedDocs) {
      app.supporting_documents.push(doc);
    }

    // Update the last pending document request if available
    if (Array.isArray(app.document_requests) && app.document_requests.length > 0) {
      const pendingIdx = [...app.document_requests].reverse().findIndex(r => r.status === 'pending');
      const targetIdx = pendingIdx !== -1 ? (app.document_requests.length - 1 - pendingIdx) : (app.document_requests.length - 1);
      if (app.document_requests[targetIdx]) {
        app.document_requests[targetIdx].replied_at = new Date();
        app.document_requests[targetIdx].reply_note = reply_note;
        app.document_requests[targetIdx].reply_attachments = uploadedDocs;
        app.document_requests[targetIdx].status = 'replied';
      }
    }

    await pushHistory(app, app.status, `Client replied to document request with ${uploadedDocs.length} attachment(s).`, req.user._id);
    const data = await app.save();

    try {
      emitAddOnUpdate(data, 'documents_replied');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    const ctx = await resolveAddOnContext(data);
    await notifyAdmins(
      'Client Replied to Document Request 📎',
      `Client (${ctx.companyName} — ${ctx.siteName}) uploaded ${uploadedDocs.length} document(s) for add-on request (${ctx.appRef}).`
    );
    await notifyAssignedFoodTechs(data, {
      subject: '📎 Client Replied to Document Request',
      heading: 'Client Replied to Document Request 📎',
      messageHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The client has replied to your document request with <strong>${uploadedDocs.length} attachment(s)</strong>.
        </p>
        ${reply_note ? `<div style="background:#f0fdf4;border-left:4px solid #16a34a;padding:12px 16px;margin:12px 0;border-radius:6px;font-size:13.5px;color:#14532d"><strong>Client Note:</strong><br/>${reply_note}</div>` : ''}
      `
    });

    res.json({ data, message: 'Your reply and documents have been submitted to HFA successfully.' });
  } catch (err) {
    console.error('[AddOn] reply-more-documents error:', err);
    res.status(500).json({ error: err.message || 'Server error submitting reply' });
  }
});

// ─── PUT /api/add-on-applications/:id/submit-all-responses ───────────────────
// Client: Final submit when responses for ALL products have been saved
router.put('/:id/submit-all-responses', authenticateToken, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (req.user.role === 'client') {
      const allowed = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
      if (!allowed.includes(app.client_id.toString())) {
        return res.status(403).json({ error: 'Access denied.' });
      }
    }
    if (app.status !== 'product_approval_form_enabled') {
      return res.status(400).json({ error: 'The Product Approval Form is not currently awaiting submission.' });
    }

    const productCount = app.products?.length || 0;
    const responses = app.product_approval_form?.product_responses || [];

    // Check if every product has a saved response
    for (let i = 0; i < productCount; i++) {
      const resp = responses.find(r => r.product_index === i && r.is_saved);
      if (!resp) {
        return res.status(400).json({ error: `Please save a response for product #${i + 1} (${app.products[i].name}) before submitting.` });
      }
    }

    app.product_approval_form.submitted_at = new Date();
    await pushHistory(app, 'product_approval_form_enabled', 'Client submitted Product Approval Form responses for all products. Awaiting review.', req.user._id);

    const data = await app.save();
    emitAddOnUpdate(data, 'form_submitted');

    // Notify admins & assigned FTs
    const ctx = await resolveAddOnContext(data);
    await notifyAdmins(
      'Product Approval Form Received 📋',
      `Client (${ctx.companyName} — ${ctx.siteName}) has submitted Product Approval Form responses for all ${productCount} product(s) (${ctx.appRef}).`
    );
    await notifyAssignedFoodTechs(data, {
      subject: '📋 Product Approval Form Submitted by Client',
      heading: 'Product Approval Form Submitted 📋',
      messageHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The client has completed and submitted Product Approval Form responses for all <strong>${productCount} product(s)</strong>. Please review the submission and proceed to create the Logsheet.
        </p>
      `
    });

    // Confirm to contact person
    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '✅ HFA: Product Approval Form Responses Received',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your Product Approval Form responses for all <strong>${productCount} product(s)</strong> have been successfully received by HFA. Our team will review your submission and proceed to the next stage.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">You will be notified when your application progresses.</p>
      `
    });

    res.json({ data, message: 'All product responses submitted successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/add-on-applications/:id/create-logsheet ───────────────────────
// FT Manager / FT: Create Logsheet (reuses ApplicationLogsheet infrastructure with source_type=addon_application)
router.post('/:id/create-logsheet', authenticateToken, requireFoodTech, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id)
      .populate('client_id', 'company_name full_name email')
      .populate('certificate_id', 'certificate_number issue_date expiry_date');
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    let logsheet = await ApplicationLogsheet.findOne({ addon_application_id: app._id });

    const appNum = String(app.application_number || '').toUpperCase();
    const rawType = String(app.addon_type || '').toLowerCase();
    const hasAddProduct = Array.isArray(app.products) && app.products.some(p => p.type === 'Add product' || String(p.type || '').toLowerCase().includes('add'));
    const isRemoveProduct = Boolean(
      rawType === 'remove_product' ||
      rawType === 'remove' ||
      appNum.includes('-RP-') ||
      appNum.includes('-RM-') ||
      (Array.isArray(app.products) && app.products.length > 0 && app.products.every(p => String(p.type || '').toLowerCase().includes('remove')))
    );
    const isChangeIngredients = Boolean(
      rawType === 'change_ingredients' ||
      rawType === 'change_ingredient' ||
      rawType === 'change' ||
      appNum.includes('-CI-') ||
      (Array.isArray(app.products) && app.products.length > 0 && app.products.every(p => String(p.type || '').toLowerCase().includes('change') && !String(p.type || '').toLowerCase().includes('supplier') && !String(p.type || '').toLowerCase().includes('manufacturer')))
    );
    const isChangeSupplier = Boolean(
      rawType === 'change_supplier' ||
      rawType === 'change_supplier_manufacturer' ||
      appNum.includes('-CS-') ||
      (Array.isArray(app.products) && app.products.length > 0 && app.products.every(p => String(p.type || '').toLowerCase().includes('supplier') || String(p.type || '').toLowerCase().includes('manufacturer')))
    );

    const isNoFormNeeded = isRemoveProduct || isChangeIngredients || isChangeSupplier || !hasAddProduct;
    const isRedo = Boolean(
      req.body.is_redo ||
      req.body.clear_signatures ||
      logsheet ||
      ['logsheet_created', 'waiting_sharia_signature', 'product_form_approved', 'ready_for_certificate', 'certificate_issued'].includes(app.status)
    );

    if (['rejected', 'on_hold'].includes(app.status)) {
      return res.status(400).json({ error: `Cannot create or redo a logsheet for an application that is ${app.status}.` });
    }

    if (!isNoFormNeeded && !isRedo && app.status !== 'all_forms_received') {
      return res.status(400).json({ error: 'All Product Approval Forms must be received before creating a logsheet.' });
    }

    const { _id, id, __v, createdAt, updatedAt, created_at, updated_at, ...logsheetData } = req.body;
    delete logsheetData.__v;
    delete logsheetData._id;
    delete logsheetData.id;
    delete logsheetData.createdAt;
    delete logsheetData.updatedAt;
    delete logsheetData.created_at;
    delete logsheetData.updated_at;

    if (logsheet) {
      const updatePayload = {
        ...logsheetData,
        source_type: 'addon_application',
        addon_application_id: app._id,
        updated_at: new Date()
      };
      const shouldClearSigs = Boolean(
        (req.body.clear_signatures === true || logsheetData.clear_signatures === true) &&
        !req.body.is_redo &&
        !logsheetData.is_redo
      );
      delete updatePayload.clear_signatures;
      delete updatePayload.is_redo;

      if (shouldClearSigs) {
        updatePayload.mufti_signature = null;
        updatePayload.mufti_sign_name = null;
        updatePayload.mufti_sign_date = null;
        updatePayload.ceo_signature = null;
        updatePayload.ceo_sign_name = null;
        updatePayload.ceo_sign_date = null;
        updatePayload.manager_signature = null;
        updatePayload.manager_sign_name = null;
        updatePayload.manager_sign_date = null;
        updatePayload.mufti2_signature = null;
        updatePayload.mufti2_sign_name = null;
        updatePayload.mufti2_sign_date = null;
        updatePayload.status = 'Waiting for Signature';
      } else {
        // Preserve existing signed signatures when redoing/updating logsheet
        if (logsheet.mufti_signature) {
          updatePayload.mufti_signature = logsheet.mufti_signature;
          updatePayload.mufti_sign_name = logsheet.mufti_sign_name;
          updatePayload.mufti_sign_date = logsheet.mufti_sign_date;
        }
        if (logsheet.ceo_signature) {
          updatePayload.ceo_signature = logsheet.ceo_signature;
          updatePayload.ceo_sign_name = logsheet.ceo_sign_name;
          updatePayload.ceo_sign_date = logsheet.ceo_sign_date;
        }
        if (logsheet.manager_signature) {
          updatePayload.manager_signature = logsheet.manager_signature;
          updatePayload.manager_sign_name = logsheet.manager_sign_name;
          updatePayload.manager_sign_date = logsheet.manager_sign_date;
        }
        if (logsheet.mufti2_signature) {
          updatePayload.mufti2_signature = logsheet.mufti2_signature;
          updatePayload.mufti2_sign_name = logsheet.mufti2_sign_name;
          updatePayload.mufti2_sign_date = logsheet.mufti2_sign_date;
        }
        updatePayload.status = logsheet.status || 'Waiting for Signature';
      }

      logsheet = await ApplicationLogsheet.findByIdAndUpdate(
        logsheet._id,
        { $set: updatePayload },
        { new: true, runValidators: false }
      );
    } else {
      logsheet = new ApplicationLogsheet({
        source_type: 'addon_application',
        addon_application_id: app._id,
        client_id: app.client_id._id,
        created_by: req.user._id,
        company_name: logsheetData.company_name || app.client_id?.company_name || app.client_id?.full_name,
        contact_person: logsheetData.contact_person || app.contact_name,
        contact_email: logsheetData.contact_email || app.contact_email,
        ...logsheetData,
        status: 'Waiting for Signature'
      });
      await logsheet.save();
    }

    app.logsheet_id = logsheet._id;
    if (!isRedo || !['product_form_approved', 'ready_for_certificate', 'completed'].includes(app.status)) {
      app.status = 'logsheet_created';
    }
    await pushHistory(app, app.status, isRedo ? 'Logsheet details updated (existing signatures preserved).' : 'Logsheet created. Awaiting Shari\'a Board signatures.', req.user._id);

    const data = await app.save();
    emitAddOnUpdate(data, 'logsheet_created');

    // Send signatory email notifications (reuse LOGSHEET_SIGNATORY_EMAILS pattern & copy superadmins)
    const envAddresses = (process.env.LOGSHEET_SIGNATORY_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);
    const superadminEmails = await getSuperadminEmails();
    const addresses = Array.from(new Set([...envAddresses, ...superadminEmails]));
    const loginUrl = `${getAdminUrl()}/login`;
    if (addresses.length > 0) {
      for (const addr of addresses) {
        try {
          await sendEmail({
            to: addr,
            subject: `LogSheet Signature Required — Add-on Application (${app.client_id?.company_name || app.client_id?.full_name})`,
            html: `
              <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px">
                <div style="background:linear-gradient(135deg,#0e7490,#0891b2);border-radius:8px 8px 0 0;padding:24px;text-align:center;color:white">
                  <h2 style="margin:0;font-size:22px;font-weight:800">Halal Food Authority</h2>
                  <p style="margin:4px 0 0;font-size:14px;opacity:0.9">Add-on Application LogSheet Signature Request</p>
                </div>
                <div style="padding:24px;background:white;border-radius:0 0 8px 8px">
                  <h3 style="color:#1e293b;margin-top:0">Your Signature is Required</h3>
                  <p style="font-size:14px;color:#475569;line-height:1.6">
                    A Logsheet has been created for an <strong>Add-on Product Application</strong> and requires Shari'a Board signatures before proceeding.
                  </p>
                  <div style="background:#f1f5f9;padding:16px;border-radius:8px;margin:20px 0">
                    <strong style="font-size:13px">Company:</strong> ${app.client_id?.company_name || app.client_id?.full_name}<br/>
                    <strong style="font-size:13px">Products:</strong> ${app.products?.length} product(s)
                  </div>
                  <div style="text-align:center;margin-top:24px">
                    <a href="${loginUrl}" style="display:inline-block;padding:12px 28px;background:#0e7490;color:white;text-decoration:none;border-radius:6px;font-weight:700;font-size:14px">Log In to Sign LogSheet</a>
                  </div>
                </div>
              </div>
            `
          });
        } catch (e) {
          console.error(`[AddOn] Failed to send signatory email to ${addr}:`, e.message);
        }
      }
    }

    // Notify contact person
    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '📋 HFA: Logsheet Created — Awaiting Shari\'a Board Signature',
      bodyHtml: `<p style="font-size:14px;color:#334155;line-height:1.6">Your add-on application is progressing. A Logsheet has been created and is now awaiting the Shari'a Board signature. You will be notified once the approval is complete.</p>`
    });

    res.status(201).json({ data: logsheet, addon: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/add-on-applications/:id/logsheet ───────────────────────────────
// Get the logsheet associated with this add-on application
router.get('/:id/logsheet', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'client') return res.status(403).json({ error: 'Access denied' });

    const logsheet = await ApplicationLogsheet.findOne({ addon_application_id: req.params.id });
    if (!logsheet) return res.status(404).json({ error: 'No logsheet found for this application' });
    res.json({ data: logsheet });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/sharia-signed ──────────────────────────
// Called internally (or by logsheet sign-off) when logsheet reaches 3/4 signatures
// This transitions add-on status to waiting_sharia_signature → product_form_approved
router.put('/:id/sharia-signed', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (!['logsheet_created', 'waiting_sharia_signature'].includes(app.status)) {
      return res.status(400).json({ error: 'Application must be in logsheet_created or waiting_sharia_signature status.' });
    }

    app.status = 'product_form_approved';
    await pushHistory(app, 'product_form_approved', 'Shari\'a Board signature complete. Product Form Approved.', req.user._id);

    const data = await app.save();
    emitAddOnUpdate(data, 'product_form_approved');

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '✅ HFA: Product Form Approved',
      bodyHtml: `<p style="font-size:14px;color:#334155;line-height:1.6">Great news! Your Product Form has been approved by the Shari'a Board. Your application is now ready for the final certificate update.</p>`
    });

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/approve-form ───────────────────────────
// Admin: Approve Product Form (manual approval action after logsheet sign-off)
router.put('/:id/approve-form', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (!['logsheet_created', 'waiting_sharia_signature', 'all_forms_received'].includes(app.status)) {
      return res.status(400).json({ error: 'Logsheet must exist before approving the product form.' });
    }

    app.status = 'product_form_approved';
    await pushHistory(app, 'product_form_approved', 'Product Form approved by admin.', req.user._id);
    const data = await app.save();
    emitAddOnUpdate(data, 'product_form_approved');

    // Also advance to ready_for_certificate immediately
    app.status = 'ready_for_certificate';
    await pushHistory(app, 'ready_for_certificate', 'Application ready for final certificate update.', req.user._id);
    const finalData = await app.save();
    emitAddOnUpdate(finalData, 'ready_for_certificate');

    // Update associated logsheet status to 'Waiting For Certificate' so it appears in the Waiting for Certificate logsheet view
    try {
      await ApplicationLogsheet.updateMany(
        {
          $or: [
            { addon_application_id: app._id },
            { application_id: app._id },
            { source_type: 'addon_application', addon_application_id: app._id }
          ]
        },
        { $set: { status: 'Waiting For Certificate', updated_at: new Date() } }
      );
    } catch (logsheetErr) {
      console.error('[AddOn] Failed to sync logsheet status:', logsheetErr.message);
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '🎉 HFA: Product Form Approved — Ready for Certificate',
      bodyHtml: `<p style="font-size:14px;color:#334155;line-height:1.6">Your Product Form has been approved. Your application is now <strong>Ready for Certificate</strong> — the HFA team will complete the final update to your certificate shortly.</p>`
    });

    res.json({ data: finalData });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUT /api/add-on-applications/:id/remove-products ─────────────────────────
// Admin: Process Remove Product decision from Logsheet
router.put('/:id/remove-products', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    let selectedProducts = req.body.selected_products || [];
    if (typeof selectedProducts === 'string') {
      try { selectedProducts = JSON.parse(selectedProducts); } catch { selectedProducts = [selectedProducts]; }
    }

    // Default to app.products if none specified
    if (!selectedProducts || selectedProducts.length === 0) {
      selectedProducts = app.products || [];
    }

    if (!Array.isArray(app.removed_products_history)) {
      app.removed_products_history = [];
    }

    // Build normalized client IDs
    const clientIds = [
      app.client_id,
      app.client_id?.toString?.(),
      ...(mongoose.isValidObjectId(app.client_id) ? [new mongoose.Types.ObjectId(app.client_id)] : [])
    ].filter(Boolean);

    for (const item of selectedProducts) {
      const prodName = typeof item === 'object' ? (item.name || item.original_name) : item;
      const prodCode = typeof item === 'object' ? (item.code || '') : '';
      if (!prodName) continue;

      // Add to removed history
      app.removed_products_history.push({
        name: prodName,
        code: prodCode,
        removed_at: new Date(),
        removed_by: req.user._id
      });

      // 1. Completely delete from Product collection (case-insensitive name regex, code, barcode, across clientIds)
      const nameRegex = new RegExp(`^${String(prodName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      const deleteConditions = [
        { client_id: { $in: clientIds }, name: { $regex: nameRegex } }
      ];
      if (prodCode && String(prodCode).trim()) {
        deleteConditions.push(
          { client_id: { $in: clientIds }, code: String(prodCode).trim() },
          { client_id: { $in: clientIds }, barcode: String(prodCode).trim() }
        );
      }
      await Product.deleteMany({ $or: deleteConditions });
    }

    // 2. Scrub removed products from ALL linked Certificates (products_covered AND product_details)
    try {
      const certConditions = [
        ...(app.certificate_id ? [{ _id: app.certificate_id }] : []),
        { client_id: { $in: clientIds.map(String) } }
      ];
      if (app.site_id) certConditions.push({ site_id: app.site_id });

      const linkedCerts = await Certificate.find({ $or: certConditions });
      for (const certDoc of linkedCerts) {
        let certChanged = false;

        // Scrub from products_covered
        if (Array.isArray(certDoc.products_covered)) {
          const origLen = certDoc.products_covered.length;
          certDoc.products_covered = certDoc.products_covered.filter(pCovered => {
            const trimmed = String(pCovered || '').trim().toLowerCase();
            return !selectedProducts.some(sp => {
              const targetName = String(typeof sp === 'object' ? (sp.name || sp.original_name) : sp).trim().toLowerCase();
              return trimmed === targetName || trimmed.startsWith(`${targetName} (`) || trimmed.startsWith(`${targetName} -`);
            });
          });
          if (certDoc.products_covered.length !== origLen) certChanged = true;
        }

        // Scrub from product_details
        if (Array.isArray(certDoc.product_details)) {
          const origLen = certDoc.product_details.length;
          certDoc.product_details = certDoc.product_details.filter(pd => {
            const pdName = String(pd.name || '').trim().toLowerCase();
            const pdCode = String(pd.code || '').trim().toLowerCase();
            return !selectedProducts.some(sp => {
              const targetName = String(typeof sp === 'object' ? (sp.name || sp.original_name) : sp).trim().toLowerCase();
              const targetCode = String(typeof sp === 'object' ? sp.code : '').trim().toLowerCase();
              if (pdName === targetName) return true;
              if (targetCode && pdCode === targetCode) return true;
              return false;
            });
          });
          if (certDoc.product_details.length !== origLen) certChanged = true;
        }

        if (certChanged) {
          certDoc.updated_at = new Date();
          await certDoc.save();
          try {
            regenerateCertPdf(certDoc);
          } catch (_) {}
        }
      }
    } catch (certErr) {
      console.warn('[AddOn] Failed to scrub removed products from certificates:', certErr.message);
    }

    // Advance application status to ready_for_certificate
    app.status = 'ready_for_certificate';
    await pushHistory(app, 'ready_for_certificate', `${selectedProducts.length} product(s) removed. Application ready for certificate.`, req.user._id);
    const data = await app.save();

    // Mark associated logsheet as 'Waiting For Certificate'
    try {
      await ApplicationLogsheet.updateMany(
        {
          $or: [
            { addon_application_id: app._id },
            { application_id: app._id },
            { source_type: 'addon_application', addon_application_id: app._id }
          ]
        },
        { $set: { status: 'Waiting For Certificate', updated_at: new Date() } }
      );
    } catch (logErr) {
      console.error('[AddOn] Failed to sync logsheet status for remove-products:', logErr.message);
    }

    try {
      emitAddOnUpdate(data, 'ready_for_certificate');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          'Products Removed ✅',
          `The requested products have been successfully removed from your certified product list.`,
          'success',
          `/addon-applications/${app._id}/track`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '✅ HFA: Products Removed from Certification',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The requested product(s) have been verified by the Committee and <strong>removed</strong> from your active certification list.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          An updated certificate reflecting these changes will be prepared and issued shortly.
        </p>
      `
    });

    res.json({ data, message: 'Products removed successfully and application set to Ready for Certificate.' });
  } catch (err) {
    console.error('[AddOn] remove-products error:', err);
    res.status(500).json({ error: err.message || 'Server error removing products' });
  }
});

// ─── PUT /api/add-on-applications/:id/accept-ingredients ─────────────────────
// Admin: Process Ingredients Accepted decision from Logsheet (NO CERTIFICATE GENERATED)
router.put('/:id/accept-ingredients', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    const isSupplier = app.addon_type === 'change_supplier';
    if (isSupplier) {
      app.supplier_accepted_at = new Date();
      app.supplier_accepted_by = req.user._id;
    } else {
      app.ingredients_accepted_at = new Date();
      app.ingredients_accepted_by = req.user._id;
    }
    app.status = 'completed';

    const historyNote = isSupplier
      ? 'Supplier/Manufacturer changes accepted and approved by HFA. Application completed without certificate generation.'
      : 'Ingredient changes accepted and approved by HFA. Application completed without certificate generation.';

    await pushHistory(app, 'completed', historyNote, req.user._id);
    const data = await app.save();

    // Mark associated logsheet as 'Completed'
    try {
      await ApplicationLogsheet.updateMany(
        {
          $or: [
            { addon_application_id: app._id },
            { application_id: app._id },
            { source_type: 'addon_application', addon_application_id: app._id }
          ]
        },
        { $set: { status: 'Completed', updated_at: new Date() } }
      );
    } catch (logErr) {
      console.error('[AddOn] Failed to sync logsheet status for accept-ingredients:', logErr.message);
    }

    try {
      emitAddOnUpdate(data, 'completed');
    } catch (e) {
      console.warn('[AddOn] Failed to emit socket update:', e.message);
    }

    // Notify client
    try {
      const client = await User.findById(app.client_id);
      if (client) {
        await createNotification(
          client._id,
          isSupplier ? 'Supplier/Manufacturer Changes Accepted! 🎉' : 'Ingredient Changes Accepted! 🎉',
          isSupplier ? 'Your change of supplier/manufacturer application has been accepted and completed.' : 'Your change of ingredients application has been accepted and completed.',
          'success',
          `/addon-applications/${app._id}/track`
        );
      }
    } catch (e) {
      console.warn('[AddOn] Failed to create notification:', e.message);
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: isSupplier ? '🎉 HFA: Supplier/Manufacturer Changes Accepted' : '🎉 HFA: Ingredient Changes Accepted',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your application for <strong>${isSupplier ? 'Change of Supplier / Manufacturer' : 'Change of Ingredients'}</strong> has been reviewed and <strong>accepted</strong> by the Halal Committee.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          The requested ${isSupplier ? 'supplier / manufacturer updates' : 'formulation changes'} have been endorsed and your application is now <strong>completed</strong>.
        </p>
      `
    });

    res.json({ data, message: `${isSupplier ? 'Supplier/manufacturer' : 'Ingredient'} changes accepted and application completed successfully.` });
  } catch (err) {
    console.error('[AddOn] accept-ingredients error:', err);
    res.status(500).json({ error: err.message || 'Server error accepting changes' });
  }
});

// Alias for accept-supplier
router.put('/:id/accept-supplier', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res, next) => {
  req.url = `/${req.params.id}/accept-ingredients`;
  router.handle(req, res, next);
});

// ─── PUT /api/add-on-applications/:id/complete ───────────────────────────────
// Admin: Issue Certificate — applies all product changes to Certificate.products_covered and regenerates PDF
router.put('/:id/complete', authenticateToken, requireFoodTechManagerOrAdmin, async (req, res) => {
  try {
    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });
    if (!['ready_for_certificate', 'product_form_approved'].includes(app.status)) {
      return res.status(400).json({ error: 'Application must be in "Ready for Certificate" or "Product Form Approved" status before completing.' });
    }

    let cert = null;
    const targetCertId = req.body?.certificate_id || app.certificate_id;
    if (targetCertId) {
      cert = await Certificate.findById(targetCertId);
    }

    // Robust fallbacks if certificate is not explicitly linked
    if (!cert && app.application_id) {
      cert = await Certificate.findOne({ application_id: app.application_id });
    }
    if (!cert && app.site_id) {
      cert = await Certificate.findOne({ site_id: app.site_id, client_id: app.client_id });
    }
    if (!cert && app.client_id) {
      cert = await Certificate.findOne({ client_id: app.client_id, status: 'active' });
    }
    if (!cert && app.client_id) {
      cert = await Certificate.findOne({ client_id: app.client_id }).sort({ issue_date: -1, created_at: -1, createdAt: -1 });
    }

    if (!cert) {
      // Auto-create an active Certificate for this client
      const clientUser = await User.findById(app.client_id);
      const companyForId = clientUser?.company_name || clientUser?.full_name || 'HFA';
      const certNumber = generateHfaId(companyForId, 'AD');
      cert = new Certificate({
        certificate_number: certNumber,
        client_id: app.client_id,
        site_id: app.site_id,
        application_id: app.application_id,
        company_name: clientUser?.company_name || clientUser?.full_name || 'Halal Certified Client',
        company_address: clientUser?.address || '—',
        scope: 'Halal Food & Products Certification',
        issue_date: new Date(),
        expiry_date: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        products_covered: [],
        status: 'active'
      });
      await cert.save();
    }

    // Ensure app is linked to the resolved certificate
    if (!app.certificate_id || app.certificate_id.toString() !== cert._id.toString()) {
      app.certificate_id = cert._id;
    }

    let products = Array.isArray(cert.products_covered) ? [...cert.products_covered] : [];
    let productDetails = Array.isArray(cert.product_details) ? [...cert.product_details] : [];

    // Apply each product entry's action to the certificate's products_covered array, product_details array, and Product collection
    for (const p of app.products) {
      if (p.type === 'Add product') {
        const prodName = p.new_name || p.name;
        if (prodName) {
          if (!products.includes(prodName)) {
            // Push to the end so it always stays at the bottom
            products.push(prodName);
          }
          // Also append to product_details at the end (bottom)
          const existingDetailIdx = productDetails.findIndex(pd => (pd.name || '').trim().toLowerCase() === prodName.trim().toLowerCase());
          const newCode = p.new_code || p.code || '';
          if (existingDetailIdx === -1) {
            productDetails.push({
              name: prodName,
              code: newCode,
              category: cert.scope || cert.product_category || 'Halal Certified',
              description: p.description || '',
              barcode: newCode
            });
          } else if (newCode) {
            productDetails[existingDetailIdx].code = newCode;
            productDetails[existingDetailIdx].barcode = newCode;
          }

          // Add or activate in Product collection
          await Product.findOneAndUpdate(
            { client_id: app.client_id, name: prodName },
            { 
              client_id: app.client_id, 
              name: prodName, 
              barcode: p.new_code || p.code || '', 
              category: cert.scope || 'Halal Certified Product',
              status: 'active',
              certificate_id: cert._id.toString()
            },
            { upsert: true, new: true }
          );
        }
      } else if (p.type === 'Remove product') {
        const targetName = p.original_name || p.name;
        products = products.filter(pr => pr !== targetName);
        productDetails = productDetails.filter(pd => (pd.name || '').trim().toLowerCase() !== targetName.trim().toLowerCase());
        // Remove from Product collection so only approved products show
        await Product.deleteMany({ client_id: app.client_id, name: targetName });
      } else if (p.type === 'Change name/code') {
        const oldName = p.original_name || p.name;
        const newName = p.new_name || p.name;
        const newCode = p.new_code || p.code || '';
        
        products = products.map(pr => pr === oldName ? (newCode ? `${newCode} - ${newName}` : newName) : pr);
        productDetails = productDetails.map(pd => {
          if ((pd.name || '').trim().toLowerCase() === oldName.trim().toLowerCase()) {
            return {
              ...pd,
              name: newName,
              code: newCode || pd.code,
              barcode: newCode || pd.barcode
            };
          }
          return pd;
        });
        
        // Update product in Product collection
        await Product.findOneAndUpdate(
          { client_id: app.client_id, name: oldName },
          { 
            name: newName, 
            barcode: newCode, 
            status: 'active',
            certificate_id: cert._id.toString()
          }
        );
      }
    }

    cert.products_covered = products;
    cert.product_details = productDetails;
    cert.updated_at = new Date();
    await cert.save();

    app.status = 'completed';
    await pushHistory(app, 'completed', `Completed. Certificate ${cert.certificate_number} product list updated.`, req.user._id);
    const data = await app.save();
    emitAddOnUpdate(data, 'completed');

    // Mark associated logsheet as 'Completed'
    try {
      await ApplicationLogsheet.updateMany(
        {
          $or: [
            { addon_application_id: app._id },
            { application_id: app._id },
            { source_type: 'addon_application', addon_application_id: app._id }
          ]
        },
        { $set: { status: 'Completed', updated_at: new Date() } }
      );
    } catch (logsheetErr) {
      console.error('[AddOn] Failed to mark logsheet completed:', logsheetErr.message);
    }

    // Regenerate PDF async
    regenerateCertPdf(cert);

    // Notify client
    const client = await User.findById(app.client_id);
    if (client) {
      await createNotification(
        client._id,
        'Add-on Application Completed! 🎉',
        `Your add-on application is complete. Certificate ${cert.certificate_number} has been updated.`,
        'success',
        '/certificates'
      );
    }

    await sendContactEmail({
      contactEmail: app.contact_email,
      contactName: app.contact_name,
      subject: '🎉 HFA: Certificate Updated — Add-on Application Complete',
      bodyHtml: `
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your add-on product application has been <strong>completed</strong>.
        </p>
        <p style="font-size:14px;color:#334155;line-height:1.6">
          Your certificate (<strong>${cert.certificate_number}</strong>) has been updated with the requested product changes. An updated certificate document will be available shortly in your portal.
        </p>
      `
    });

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/add-on-applications/:id/mark-done — Mark an add-on application as Done (requires Done privilege)
router.put('/:id/mark-done', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    const hasDonePrivilege = isSuperAdmin || Boolean(req.user.can_mark_done);
    if (!hasDonePrivilege) {
      return res.status(403).json({ error: 'You do not have the Done Privilege required to mark items as done.' });
    }

    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    if (!app.previous_status || app.previous_status === 'done' || app.previous_status === 'Done') {
      app.previous_status = app.status;
    }
    app.status = 'done';
    app.marked_done_at = new Date();
    app.marked_done_by = req.user._id;
    await app.save();

    res.json({ data: app, message: 'Add-on application marked as Done successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/add-on-applications/:id/restore — Restore an add-on application from Done status (requires Done privilege)
router.put('/:id/restore', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    const hasDonePrivilege = isSuperAdmin || Boolean(req.user.can_mark_done);
    if (!hasDonePrivilege) {
      return res.status(403).json({ error: 'You do not have the Done Privilege required to restore items.' });
    }

    const app = await AddOnApplication.findById(req.params.id);
    if (!app) return res.status(404).json({ error: 'Add-on application not found' });

    const { targetStatus: customTargetStatus } = req.body || {};
    let targetStatus = customTargetStatus && customTargetStatus !== 'done' && customTargetStatus !== 'Done'
      ? customTargetStatus
      : app.previous_status;

    if (!targetStatus || targetStatus === 'done' || targetStatus === 'Done') {
      const validHistory = (app.statusHistory || []).slice().reverse().find(h => h.status && h.status !== 'done' && h.status !== 'Done');
      targetStatus = validHistory ? validHistory.status : 'submitted';
    }

    app.status = targetStatus;
    app.restored_at = new Date();
    app.restored_by = req.user._id;
    if (Array.isArray(app.statusHistory)) {
      app.statusHistory.push({
        status: targetStatus,
        changedAt: new Date(),
        changedBy: req.user._id,
        note: `Add-on application restored from Done back to ${targetStatus}`
      });
    }
    await app.save();

    res.json({ data: app, message: `Add-on application restored to "${targetStatus}" successfully` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
