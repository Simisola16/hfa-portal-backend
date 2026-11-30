import express from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import Certificate from '../models/Certificate.js';
import Application from '../models/Application.js';
import AddOnApplication from '../models/AddOnApplication.js';
import ApplicationLogsheet from '../models/ApplicationLogsheet.js';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Site from '../models/Site.js';
import Invoice from '../models/Invoice.js';
import ExtensionApplication from '../models/ExtensionApplication.js';
import ExtensionLogsheet from '../models/ExtensionLogsheet.js';
import { uploadToS3, generateS3Key, getS3PathFromKey } from '../lib/s3.js';
import { authenticateToken, requireAdmin, requireSuperAdmin, requireCertificateOfficer, requireDirectCertificatePermission, requireReviewCertificatePrivilege, requireActivateDeactivateCertificatePrivilege } from '../middleware/auth.js';
import { createNotification } from '../lib/notifications.js';
import { generateHfaId } from '../lib/idGenerator.js';
import dotenv from 'dotenv';
import { generateCertificate, normalizeCertificateType, CERTIFICATE_SCHEMES } from '../services/certificateGenerator.js';
import { generateSurveillanceLetter } from '../services/surveillanceLetterGenerator.js';
import { getClientUrl, getBackendUrl, resolveCertificateUrl } from '../lib/urls.js';
import { getSuperadminEmails, sendEmail, emailFrom } from '../lib/mailer.js';

dotenv.config();

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// Helper: recognize all admin and staff roles
const isAdminUser = (user, req) => {
  if (!user) return false;
  if (req?.userModelType === 'Admin') return true;
  if (user.constructor?.modelName === 'Admin') return true;
  if (user.role === 'superadmin' || user.roles?.includes('superadmin')) return true;
  const adminRoles = [
    'admin', 'superadmin', 'scheme_manager', 'certificate_officer',
    'accountant', 'inspector', 'audit_manager', 'food_tech_manager',
    'food_tech', 'support_manager'
  ];
  if (adminRoles.includes(user.role)) return true;
  if (Array.isArray(user.roles) && user.roles.some(r => adminRoles.includes(r))) return true;
  return user.role !== 'client';
};

// Middleware: ensure final invoice is sent and paid before certificate issuance
async function requireFinalInvoicePaidForCertificate(req, res, next) {
  try {
    const application_id = req.body.application_id || req.body.applicationId;
    if (!application_id || application_id === 'undefined' || application_id === 'null' || application_id === 'direct') return next();

    if (!mongoose.Types.ObjectId.isValid(application_id)) {
      return next();
    }

    const app = await Application.findById(application_id);
    if (!app) {
      const addOn = await AddOnApplication.findById(application_id);
      if (addOn) {
        return next();
      }
      // If application_id is not an Application or AddOn, it might be a logsheet or direct issuance
      return next();
    }

    // Renewal & Surveillance applications require invoice payment before certificate / letter issuance
    const isRenewal = (
      String(app.application_type || '').toLowerCase().includes('renewal') ||
      String(app.type || '').toLowerCase().includes('renewal') ||
      Boolean(app.is_renewal) ||
      Boolean(app.renewed_certificate_id) ||
      String(app.application_number || '').includes('-RE-') ||
      String(app.category || '').toLowerCase().includes('renewal')
    );
    const isSurveillance = (
      String(app.application_type || '').toLowerCase().includes('surveillance') ||
      String(app.type || '').toLowerCase().includes('surveillance') ||
      Boolean(app.is_surveillance) ||
      String(app.application_number || '').includes('-SU-') ||
      String(app.category || '').toLowerCase().includes('surveillance')
    );

    if (isRenewal || isSurveillance) {
      // Renewal & Surveillance: Existing HFA clients continue processing without being blocked by unpaid invoice
      if (!['ready_for_certificate', 'certificate_issued', 'application_successful', 'invoice_sent', 'payment_received', 'final_invoice_paid'].includes(app.status)) {
        return res.status(403).json({
          error: 'Application must be marked "Application Successful" or "Ready for Certificate" before issuing a certificate.',
          code: 'READY_FOR_CERTIFICATE_REQUIRED',
          application_status: app.status
        });
      }
      return next();
    }

    const invoices = await Invoice.find({ application_id });
    const finalInvoice = invoices.find(inv => inv.invoice_type === 'final') || (invoices.length > 0 ? invoices[invoices.length - 1] : null);

    if (finalInvoice && !['paid', 'client_paid'].includes(finalInvoice.status)) {
      return res.status(403).json({
        error: 'The Invoice must be paid before a Certificate can be issued.',
        code: 'FINAL_INVOICE_NOT_PAID',
        invoice_status: finalInvoice.status
      });
    }

    if (!['final_invoice_paid', 'ready_for_certificate', 'certificate_issued', 'application_successful'].includes(app.status)) {
      return res.status(403).json({
        error: 'Application must be marked "Ready for Certificate" or "Application Successful" before issuing a certificate.',
        code: 'READY_FOR_CERTIFICATE_REQUIRED',
        application_status: app.status
      });
    }

    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ─── PUBLIC CERTIFICATE VIEW / VERIFICATION ROUTE ───────────────────────────
// Anyone scanning a certificate QR code or clicking the certificate link can view the authentic PDF directly
const handlePublicCertificateAccess = async (req, res) => {
  try {
    const rawCertNo = req.params.certNumber || req.params.certNo || req.params[0];
    if (!rawCertNo) {
      return res.status(400).send('Certificate number is required.');
    }

    const certNo = decodeURIComponent(rawCertNo).trim();
    const safeRegex = new RegExp(`^${certNo.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i');

    const cert = await Certificate.findOne({ certificate_number: safeRegex })
      .populate('client_id site_id application_id');

    if (!cert) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Certificate Not Found | Halal Food Authority</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #1e293b; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
            .card { background: white; max-width: 500px; width: 100%; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.06); padding: 40px; text-align: center; border: 1px solid #e2e8f0; }
            .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; background: #fee2e2; color: #b91c1c; font-weight: 600; font-size: 13px; margin-bottom: 16px; }
            h1 { font-size: 22px; font-weight: 700; margin: 0 0 10px 0; color: #0f172a; }
            p { font-size: 14px; line-height: 1.6; color: #64748b; margin: 0 0 24px 0; }
            .btn { display: inline-block; background: #15803d; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="badge">Record Not Found</div>
            <h1>Certificate Not Found</h1>
            <p>No active certificate record matching <strong>${certNo}</strong> could be found in the Halal Food Authority registry.</p>
            <a href="https://halalfoodauthority.com" class="btn">Visit HFA Official Site</a>
          </div>
        </body>
        </html>
      `);
    }

    const certStatus = (cert.status || '').toLowerCase().trim();
    if (['inactive', 'superseded', 'revoked', 'deactivated'].includes(certStatus)) {
      const isRevoked = certStatus === 'revoked';
      const companyName = cert.company_name || cert.client_id?.company_name || cert.client_id?.name || '';
      return res.status(403).send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Certificate Inactive | Halal Food Authority</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #1e293b; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
            .card { background: white; max-width: 520px; width: 100%; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.06); padding: 40px; text-align: center; border: 1px solid #e2e8f0; }
            .badge-deactivated { display: inline-block; padding: 6px 14px; border-radius: 9999px; background: #fee2e2; color: #b91c1c; font-weight: 700; font-size: 13px; letter-spacing: 0.05em; text-transform: uppercase; margin-bottom: 16px; }
            .badge-inactive { display: inline-block; padding: 6px 14px; border-radius: 9999px; background: #f1f5f9; color: #475569; font-weight: 700; font-size: 13px; letter-spacing: 0.05em; text-transform: uppercase; margin-bottom: 16px; }
            .icon { font-size: 44px; margin-bottom: 12px; }
            h1 { font-size: 22px; font-weight: 700; margin: 0 0 10px 0; color: #0f172a; }
            p { font-size: 14.5px; line-height: 1.6; color: #64748b; margin: 0 0 20px 0; }
            .details { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 20px 0; text-align: left; font-size: 13.5px; }
            .detail-row { display: flex; justify-content: space-between; margin-bottom: 8px; }
            .detail-row:last-child { margin-bottom: 0; }
            .detail-label { color: #64748b; font-weight: 500; }
            .detail-value { color: #0f172a; font-weight: 600; text-align: right; }
            .btn { display: inline-block; background: #15803d; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; }
            .footer-note { font-size: 12px; color: #94a3b8; margin-top: 24px; line-height: 1.4; }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="icon">⛔</div>
            <div class="${isRevoked ? 'badge-deactivated' : 'badge-inactive'}">
              ${isRevoked ? 'Certificate Revoked' : 'Certificate Inactive / Deactivated'}
            </div>
            <h1>Certificate No Longer Valid</h1>
            <p>
              The certificate associated with this QR code has been <strong>${isRevoked ? 'revoked' : 'deactivated'}</strong> by the Halal Food Authority. This verification record is no longer active.
            </p>
            <div class="details">
              <div class="detail-row">
                <span class="detail-label">Certificate No:</span>
                <span class="detail-value">${cert.certificate_number || certNo}</span>
              </div>
              ${companyName ? `
              <div class="detail-row">
                <span class="detail-label">Company:</span>
                <span class="detail-value">${companyName}</span>
              </div>` : ''}
              <div class="detail-row">
                <span class="detail-label">Status:</span>
                <span class="detail-value" style="color: #dc2626; text-transform: capitalize;">${cert.status}</span>
              </div>
            </div>
            <p style="font-size: 13px; color: #94a3b8; margin-bottom: 24px;">
              If you require verification assistance, please contact the Halal Food Authority directly.
            </p>
            <a href="https://halalfoodauthority.com" class="btn">Visit HFA Official Site</a>
            <div class="footer-note">
              Halal Food Authority (HFA) · Official Certification Registry
            </div>
          </div>
        </body>
        </html>
      `);
    }

    // If certificate has an uploaded file URL, redirect directly to it
    if (cert.certificate_url) {
      const fullUrl = resolveCertificateUrl(cert.certificate_url, cert.certificate_number);
      return res.redirect(302, fullUrl);
    }

    // If PDF is not yet uploaded, generate it on demand
    const prods = (cert.products_covered && cert.products_covered.length > 0)
      ? cert.products_covered
      : [];

    const s3Key = generateS3Key('certificates', `${cert.certificate_number}.pdf`);
    const certPath = getS3PathFromKey(s3Key);
    const fullCertUrl = resolveCertificateUrl(certPath);

    const pdfBuffer = await generateCertificate({
      certificateType: cert.certificate_type || 'GSO MEAT',
      businessName: cert.company_name || '',
      businessAddress: cert.company_address || '',
      manufacturerAddress: cert.manufacturing_address || '',
      certificateNumber: cert.certificate_number,
      scopeOfCertification: cert.scope || '',
      productCategory: cert.scope,
      productCategories: prods,
      products: prods,
      productTableColumns: cert.product_table_columns || 2,
      issueDate: cert.issue_date || new Date(),
      expiryDate: cert.expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      certificationStartDate: cert.certification_start_date || cert.issue_date || new Date(),
      currentCycleStartDate: cert.current_cycle_start_date || cert.issue_date || new Date(),
      originalCycleStartDate: cert.original_cycle_start_date || cert.issue_date || new Date(),
      certificate_url: fullCertUrl
    });

    const newUrl = await uploadToS3(pdfBuffer, `${cert.certificate_number}.pdf`, 'application/pdf', 'certificates', s3Key);
    cert.certificate_url = newUrl;
    cert.updated_at = new Date();
    await cert.save();

    return res.redirect(302, fullCertUrl);
  } catch (err) {
    console.error('Public certificate access error:', err);
    res.status(500).json({ error: err.message });
  }
};

router.get('/public/:certNumber', handlePublicCertificateAccess);
router.get('/public/*', handlePublicCertificateAccess);
router.get('/verify/:certNumber', handlePublicCertificateAccess);
router.get('/verify/*', handlePublicCertificateAccess);
router.get('/view/:certNumber', handlePublicCertificateAccess);
router.get('/view/*', handlePublicCertificateAccess);

// GET certificate stats / counts
router.get('/stats', authenticateToken, async (req, res) => {
  try {
    const isAdminUser = req.userModelType === 'Admin' ||
      ['admin', 'superadmin', 'scheme_manager', 'certificate_officer', 'accountant', 'audit_manager', 'food_tech_manager'].includes(req.user?.role) ||
      (Array.isArray(req.user?.roles) && req.user.roles.some(r => ['admin', 'superadmin', 'scheme_manager', 'certificate_officer', 'accountant', 'audit_manager', 'food_tech_manager'].includes(r)));

    const allowedClientIds = [
      req.user._id,
      req.user._id?.toString(),
      req.user.parent_client_id,
      req.user.parent_client_id?.toString()
    ].filter(Boolean);

    const baseCountFilter = !isAdminUser
      ? { client_id: { $in: allowedClientIds }, status: { $in: ['active', 'approved', 'expired', 'renewed', 'outdated', 'superseded', 'inactive'] } }
      : {};

    const now = new Date();
    const ninetyDays = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

    const [totalCount, reviewCount, activeCount, expiringCount, expiredCount] = await Promise.all([
      Certificate.countDocuments(baseCountFilter),
      Certificate.countDocuments({ ...baseCountFilter, status: { $in: ['under_review', 'draft'] } }),
      Certificate.countDocuments({
        ...baseCountFilter,
        status: 'active',
        $or: [{ expiry_date: { $gte: now } }, { expiry_date: null }, { expiry_date: { $exists: false } }]
      }),
      Certificate.countDocuments({
        ...baseCountFilter,
        status: 'active',
        expiry_date: { $gte: now, $lte: ninetyDays }
      }),
      Certificate.countDocuments({
        ...baseCountFilter,
        $or: [
          { status: 'expired' },
          { status: 'active', expiry_date: { $lt: now } }
        ]
      })
    ]);

    res.json({
      total: totalCount,
      under_review: reviewCount,
      active: activeCount,
      expiring: expiringCount,
      expired: expiredCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET all certificates (admin: all, client: own) — paginated & filtered
router.get('/', authenticateToken, async (req, res) => {
  try {
    const isAdminUser = req.userModelType === 'Admin' ||
      ['admin', 'superadmin', 'scheme_manager', 'certificate_officer', 'accountant', 'audit_manager', 'food_tech_manager'].includes(req.user?.role) ||
      (Array.isArray(req.user?.roles) && req.user.roles.some(r => ['admin', 'superadmin', 'scheme_manager', 'certificate_officer', 'accountant', 'audit_manager', 'food_tech_manager'].includes(r)));

    const now = new Date();
    const ninetyDays = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

    const allowedClientIds = [
      req.user._id,
      req.user._id?.toString(),
      req.user.parent_client_id,
      req.user.parent_client_id?.toString()
    ].filter(Boolean);

    const andConditions = [];

    if (!isAdminUser) {
      andConditions.push({ client_id: { $in: allowedClientIds } });
      andConditions.push({ status: { $in: ['active', 'approved', 'expired', 'renewed', 'outdated', 'superseded', 'inactive'] } });
    }

    // ── Server-side filtering ──────────────────────────────────────────────────
    const { status, search, site, company, page: pageQ, limit: limitQ, all } = req.query;

    if (status && status !== 'all') {
      const s = status.toLowerCase().trim();
      if (s === 'active') {
        andConditions.push({
          status: 'active',
          $or: [{ expiry_date: { $gte: now } }, { expiry_date: null }, { expiry_date: { $exists: false } }]
        });
      } else if (s === 'expiring') {
        andConditions.push({
          status: 'active',
          expiry_date: { $gte: now, $lte: ninetyDays }
        });
      } else if (s === 'expired') {
        andConditions.push({
          $or: [
            { status: 'expired' },
            { status: 'active', expiry_date: { $lt: now } }
          ]
        });
      } else if (s === 'under_review' || s === 'review' || s === 'pending') {
        andConditions.push({
          status: { $in: ['under_review', 'draft'] }
        });
      } else if (s === 'inactive' || s === 'superseded') {
        andConditions.push({
          status: { $in: ['inactive', 'superseded'] }
        });
      } else {
        andConditions.push({ status: s });
      }
    }

    if (search && search.trim()) {
      const esc = search.trim().replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const rx = new RegExp(esc, 'i');
      andConditions.push({
        $or: [
          { certificate_number: rx },
          { company_name: rx },
          { site_name: rx },
          { scope: rx },
        ]
      });
    }

    if (site && site.trim()) {
      const escSite = site.trim().replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const rxSite = new RegExp(escSite, 'i');
      andConditions.push({ site_name: rxSite });
    }

    if (company && company.trim()) {
      const escComp = company.trim().replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const rxComp = new RegExp(`^${escComp}$`, 'i');
      andConditions.push({ company_name: rxComp });
    }

    const query = andConditions.length > 0 ? { $and: andConditions } : {};

    // If client only needs lightweight status/id mapping (e.g. logsheets checking certificate status)
    if (req.query.minimal === 'true') {
      const minData = await Certificate.find(query)
        .select('_id application_id status site_id certificate_number')
        .lean();
      return res.json({ data: minData, total: minData.length });
    }

    // Pagination (skip for clients since they have few certs; always paginate for admin)
    const fetchAll = all === 'true' || !isAdminUser;
    const page = Math.max(1, parseInt(pageQ) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(limitQ) || 50));
    const skip = (page - 1) * limit;

    // Base count filter (scoped to client if not admin)
    const baseCountFilter = !isAdminUser
      ? { client_id: { $in: allowedClientIds }, status: { $in: ['active', 'approved', 'expired', 'renewed', 'outdated', 'superseded', 'inactive'] } }
      : {};

    const [total, data, totalCount, reviewCount, activeCount, expiringCount, expiredCount] = await Promise.all([
      Certificate.countDocuments(query),
      Certificate.find(query)
        .select('-product_details')
        .populate('site_id', 'name est_name trading_name')
        .populate('application_id', 'establishment_name site_name scope status application_type category')
        .sort({ issue_date: -1, createdAt: -1 })
        .skip(fetchAll ? 0 : skip)
        .limit(fetchAll ? 0 : limit)
        .lean(),
      Certificate.countDocuments(baseCountFilter),
      Certificate.countDocuments({ ...baseCountFilter, status: { $in: ['under_review', 'draft'] } }),
      Certificate.countDocuments({
        ...baseCountFilter,
        status: 'active',
        $or: [{ expiry_date: { $gte: now } }, { expiry_date: null }, { expiry_date: { $exists: false } }]
      }),
      Certificate.countDocuments({
        ...baseCountFilter,
        status: 'active',
        expiry_date: { $gte: now, $lte: ninetyDays }
      }),
      Certificate.countDocuments({
        ...baseCountFilter,
        $or: [
          { status: 'expired' },
          { status: 'active', expiry_date: { $lt: now } }
        ]
      })
    ]);

    const counts = {
      total: totalCount,
      under_review: reviewCount,
      active: activeCount,
      expiring: expiringCount,
      expired: expiredCount
    };

    // Auto-expire: fire-and-forget background update
    const expiredIds = [];
    data.forEach(c => {
      if (c.status === 'active' && !c.is_renewed && c.expiry_date && new Date(c.expiry_date) < now) {
        c.status = 'expired';
        expiredIds.push(c._id);
      }
    });
    if (expiredIds.length > 0) {
      Certificate.updateMany(
        { _id: { $in: expiredIds } },
        { $set: { status: 'expired', updated_at: now } }
      ).catch(() => {});
    }

    // Attach has_ongoing_renewal flag using a single batched query + O(1) Map lookups
    try {
      const certIdsOnPage = data.map(c => c._id);
      const siteIdsOnPage = data.map(c => c.site_id?._id || c.site_id).filter(Boolean);

      const ongoingRenewals = await Application.find({
        $or: [
          { renewed_certificate_id: { $in: certIdsOnPage } },
          { site_id: { $in: siteIdsOnPage } }
        ],
        application_type: 'renewal',
        status: { $nin: ['rejected', 'certificate_issued'] }
      }).select('_id application_number site_id renewed_certificate_id status').lean();

      const renCertMap = new Map();
      const renSiteMap = new Map();
      ongoingRenewals.forEach(app => {
        if (app.renewed_certificate_id) renCertMap.set(String(app.renewed_certificate_id), app);
        if (app.site_id) renSiteMap.set(String(app.site_id), app);
      });

      data.forEach(c => {
        const cIdStr = String(c._id);
        const cSiteStr = c.site_id ? String(c.site_id._id || c.site_id) : '';
        const matchingApp = renCertMap.get(cIdStr) || (cSiteStr ? renSiteMap.get(cSiteStr) : null);
        c.has_ongoing_renewal = Boolean(matchingApp);
        if (matchingApp) {
          c.ongoing_renewal_id = matchingApp._id;
          c.ongoing_renewal_number = matchingApp.application_number;
          c.ongoing_renewal_status = matchingApp.status;
        }
      });
    } catch (renewalErr) {
      console.warn('Error attaching ongoing renewal data to certificates:', renewalErr.message);
    }

    res.json({
      data,
      total,
      page: fetchAll ? 1 : page,
      limit: fetchAll ? total : limit,
      totalPages: fetchAll ? 1 : Math.ceil(total / limit),
      counts
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET certificate by application ID
router.get('/application/:appId', authenticateToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.appId)) {
      return res.json({ data: null });
    }

    let data = await Certificate.findOne({
      $or: [
        { application_id: req.params.appId },
        { logsheet_id: req.params.appId },
        { extension_application_id: req.params.appId }
      ]
    }).sort({ issue_date: -1, created_at: -1, createdAt: -1 })
      .populate('site_id')
      .populate('application_id')
      .populate('logsheet_id')
      .populate('created_by', 'full_name email role')
      .populate('reviewed_by', 'full_name email role');

    if (!data) {
      const addOn = await AddOnApplication.findById(req.params.appId);
      if (addOn?.certificate_id) {
        data = await Certificate.findById(addOn.certificate_id)
          .populate('site_id')
          .populate('created_by', 'full_name email role')
          .populate('reviewed_by', 'full_name email role');
      } else {
        const extApp = await ExtensionApplication.findById(req.params.appId);
        if (extApp?.certificate_id) {
          data = await Certificate.findById(extApp.certificate_id)
            .populate('site_id')
            .populate('created_by', 'full_name email role')
            .populate('reviewed_by', 'full_name email role');
        }
      }
    }

    // Do not return former active certificates if the application has not reached certificate_issued stage
    if (data && data.status === 'active' && mongoose.isValidObjectId(req.params.appId)) {
      const appDoc = await Application.findById(req.params.appId).select('status').lean();
      if (appDoc && appDoc.status !== 'certificate_issued') {
        data = null;
      }
    }

    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/certificates/direct-history (Superadmin & Authorized Staff - MUST be before /:id)
router.get('/direct-history', authenticateToken, requireDirectCertificatePermission, async (req, res) => {
  try {
    const { page: pageQ, limit: limitQ } = req.query;
    const page = Math.max(1, parseInt(pageQ) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(limitQ) || 50));
    const skip = (page - 1) * limit;

    const baseQuery = {
      is_direct_issuance: true,
      certificate_type: { $ne: 'Extension' },
      is_extension: { $ne: true },
      notes: { $not: /Issued via Extension Application/i }
    };

    const [total, certs] = await Promise.all([
      Certificate.countDocuments(baseQuery),
      Certificate.find(baseQuery)
        .select('-product_details')
        .populate('site_id', 'name est_name trading_name head_office_address')
        .populate('issued_by', 'full_name email username')
        .sort({ issue_date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    // Batch-fetch users for this page of certs (no per-document queries)
    const userIds = [...new Set(certs.map(c => c.client_id).filter(Boolean))];
    const validUserIds = userIds.filter(id => mongoose.Types.ObjectId.isValid(id));
    const users = await User.find({ _id: { $in: validUserIds } }, 'company_name full_name email phone address country').lean();
    const userMap = {};
    users.forEach(u => { userMap[u._id.toString()] = u; });

    // Batch-fetch products for all certs on this page — eliminates N+1 queries
    const certObjectIds = certs.map(c => c._id.toString());
    const certNumbers = certs.map(c => c.certificate_number).filter(Boolean);
    const allProducts = await Product.find({
      $or: [
        { certificate_id: { $in: certObjectIds } },
        { certificate_id: { $in: certNumbers } }
      ]
    }).lean();
    const productsByCert = {};
    allProducts.forEach(p => {
      const key = p.certificate_id;
      if (!productsByCert[key]) productsByCert[key] = [];
      productsByCert[key].push(p);
    });

    const enriched = certs.map(c => ({
      ...c,
      id: c._id.toString(),
      client: userMap[c.client_id] || null,
      products: productsByCert[c._id.toString()] || productsByCert[c.certificate_number] || []
    }));

    res.json({ data: enriched, total, page, limit, totalPages: Math.ceil(total / limit) });
  } catch (err) {
    console.error('Direct history error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/certificates/preview-live (Generate on-the-fly certificate PDF for real-time review)
router.post('/preview-live', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      certificate_type,
      certificate_number,
      company_name,
      company_address,
      manufacturing_address,
      scope,
      product_category,
      issue_date,
      expiry_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      products,
      product_details,
      products_covered
    } = req.body;

    let parsedProducts = [];
    if (Array.isArray(product_details) && product_details.length > 0) {
      parsedProducts = product_details;
    } else if (Array.isArray(products) && products.length > 0) {
      parsedProducts = products;
    } else if (typeof products === 'string') {
      try {
        parsedProducts = JSON.parse(products);
      } catch {
        parsedProducts = products.split(',').map(p => ({ name: p.trim() })).filter(p => p.name);
      }
    } else if (Array.isArray(products_covered) && products_covered.length > 0) {
      parsedProducts = products_covered.map((p, idx) => ({
        code: typeof p === 'object' && p.code ? p.code : '',
        name: typeof p === 'string' ? p : (p.name || `Product ${idx + 1}`),
        description: typeof p === 'object' ? (p.description || p.name) : p
      }));
    }

    const cleanProducts = parsedProducts.map((p) => ({
      code: typeof p === 'object' && p.code ? p.code : '',
      name: typeof p === 'string' ? p.trim() : (p.name || '').trim(),
      description: typeof p === 'object' ? (p.description || p.name || '') : '',
      category: typeof p === 'object' ? (p.category || 'Halal Certified') : 'Halal Certified',
      barcode: typeof p === 'object' && p.barcode ? p.barcode : ''
    })).filter(p => p.name);

    // Keep cleanProducts empty if none selected - do not inject dummy placeholder product

    const certNo = (certificate_number && certificate_number.trim()) || 'HFA-PREVIEW-001';

    const isSurv = req.body.is_surveillance || String(certificate_type || '').toUpperCase().includes('SURVEILLANCE');
    if (isSurv) {
      const survPdfBuffer = await generateSurveillanceLetter({
        letter_number: certNo,
        issue_date: issue_date ? new Date(issue_date) : new Date(),
        audit_date: req.body.audit_date || req.body.certification_start_date || (issue_date ? new Date(issue_date) : new Date()),
        certification_start_date: req.body.certification_start_date,
        recipient_name: company_name || '',
        recipient_address: company_address || manufacturing_address || '',
        recipient_attention: req.body.recipient_attention || '',
        letter_subject: req.body.letter_subject || 'Re: Surveillance Audit Outcome',
        certificate_number: req.body.halal_certificate_number || certNo,
        standards: req.body.standards || 'UAE.S.2055-1:2015',
        letter_body: req.body.letter_body || ''
      });

      const filename = `${certNo}-surveillance-preview.pdf`;
      const previewUrl = await uploadToS3(survPdfBuffer, filename, 'application/pdf', 'surveillance');

      return res.json({
        success: true,
        previewUrl,
        certificateNumber: certNo
      });
    }

    const effectiveScope = product_category || scope || '';
    const rawTableCols = parseInt(req.body.product_table_columns || req.body.table_layout || req.body.productTableColumns || req.body.tableLayout, 10);
    const resolvedTableCols = (rawTableCols >= 1 && rawTableCols <= 3) ? rawTableCols : undefined;

    const filename = `${certNo}-preview.pdf`;
    const s3Key = generateS3Key('certificates', filename);
    const certPath = getS3PathFromKey(s3Key);
    const fullCertUrl = resolveCertificateUrl(certPath);

    const hasMeatSignal = /\b(meat|slaughter|cutting|abattoir|beef|lamb|poultry|chicken|mutton|veal|turkey|carcass|bovine|ovine)\b/i.test(effectiveScope || company_name || '');
    const isGsoSignal = /\b(gso|uae|dual)\b/i.test(effectiveScope || '');
    const fallbackCertType = isGsoSignal ? (hasMeatSignal ? 'GSO MEAT' : 'GSO NON MEAT') : (hasMeatSignal ? 'HFA SCHEME MEAT' : 'HFA SCHEME NON MEAT');

    const pdfBuffer = await generateCertificate({
      certificateType: certificate_type || fallbackCertType,
      businessName: company_name || '',
      businessAddress: company_address || '',
      manufacturerAddress: manufacturing_address || '',
      certificateNumber: certNo,
      scopeOfCertification: effectiveScope,
      productCategory: effectiveScope,
      productCategories: cleanProducts,
      products: cleanProducts,
      productTableColumns: resolvedTableCols,
      issueDate: issue_date ? new Date(issue_date) : new Date(),
      expiryDate: expiry_date ? new Date(expiry_date) : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      certificationStartDate: certification_start_date ? new Date(certification_start_date) : (issue_date ? new Date(issue_date) : new Date()),
      currentCycleStartDate: current_cycle_start_date ? new Date(current_cycle_start_date) : (issue_date ? new Date(issue_date) : new Date()),
      originalCycleStartDate: original_cycle_start_date ? new Date(original_cycle_start_date) : (issue_date ? new Date(issue_date) : new Date()),
      certificate_url: fullCertUrl
    });

    const previewUrl = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);

    res.json({
      success: true,
      previewUrl,
      certificateNumber: certNo
    });
  } catch (err) {
    console.error('Preview live certificate error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/certificates/:id/site-products (Get all products belonging to the client and site for certificate selection)
router.get('/:id/site-products', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id)
      .populate('site_id')
      .populate('application_id');

    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    // 1. Resolve client ID and user
    let clientId = cert.client_id || cert.application_id?.client_id;
    let clientUser = null;
    if (clientId && mongoose.isValidObjectId(clientId.toString())) {
      clientUser = await User.findById(clientId).select('company_name full_name email phone address country').lean();
    }
    if (!clientUser && cert.application_id) {
      const addOn = await AddOnApplication.findById(cert.application_id).populate('client_id');
      if (addOn?.client_id) {
        clientUser = typeof addOn.client_id === 'object' ? addOn.client_id : await User.findById(addOn.client_id).select('company_name full_name email phone address country').lean();
        clientId = addOn.client_id._id || addOn.client_id;
      }
    }

    // 2. Resolve site ID and site document
    let siteId = cert.site_id?._id || cert.site_id || cert.application_id?.site_id;
    let siteDoc = (cert.site_id && cert.site_id.name) ? cert.site_id : null;

    if (!siteDoc && cert.application_id) {
      const addOn = await AddOnApplication.findById(cert.application_id);
      if (addOn?.site_id) {
        siteId = siteId || addOn.site_id;
        if (mongoose.isValidObjectId(addOn.site_id.toString())) {
          siteDoc = await Site.findById(addOn.site_id).lean();
        }
      }
    }

    if (!siteDoc && siteId && mongoose.isValidObjectId(siteId.toString())) {
      siteDoc = await Site.findById(siteId).lean();
    }

    // If siteId still not found, check ApplicationLogsheet for this application
    if (!siteId && cert.application_id) {
      const logsheet = await ApplicationLogsheet.findOne({
        application_id: cert.application_id?._id || cert.application_id
      }).select('site_id site_name manufacturing_address').lean();
      if (logsheet?.site_id) {
        siteId = logsheet.site_id;
        if (!siteDoc && mongoose.isValidObjectId(siteId.toString())) {
          siteDoc = await Site.findById(siteId).lean();
        }
      }
    }

    // If still no siteDoc, try to find site by client_id (Site.client_id is a String)
    if (!siteDoc && clientId) {
      siteDoc = await Site.findOne({ client_id: clientId.toString() }).lean();
      if (siteDoc && !siteId) {
        siteId = siteDoc._id;
      }
    }

    // 3. Resolve site_id and client_id representations for robust querying
    const siteIds = [];
    if (siteId) {
      const sStr = siteId.toString();
      siteIds.push(sStr);
      if (mongoose.isValidObjectId(sStr)) {
        siteIds.push(new mongoose.Types.ObjectId(sStr));
      }
    }
    if (siteDoc?._id) {
      const sDocStr = siteDoc._id.toString();
      if (!siteIds.includes(sDocStr)) siteIds.push(sDocStr);
      if (mongoose.isValidObjectId(sDocStr)) {
        const sDocObj = new mongoose.Types.ObjectId(sDocStr);
        if (!siteIds.some(i => i instanceof mongoose.Types.ObjectId && i.equals(sDocObj))) {
          siteIds.push(sDocObj);
        }
      }
    }

    const clientIds = [];
    if (clientId) {
      const cStr = clientId.toString();
      clientIds.push(cStr);
      if (mongoose.isValidObjectId(cStr)) {
        clientIds.push(new mongoose.Types.ObjectId(cStr));
      }
    }

    let dbProducts = [];
    const seenProductIds = new Set();

    // Strategy A: Query Product collection strictly by site_id (matches both ObjectId and String)
    if (siteIds.length > 0) {
      const siteScopedProducts = await Product.find({
        $or: [
          { site_id: { $in: siteIds } },
          { 'site_id._id': { $in: siteIds } }
        ]
      })
        .populate('site_id', 'name est_name trading_name')
        .sort({ created_at: 1, _id: 1 })
        .lean();

      siteScopedProducts.forEach(p => {
        seenProductIds.add(p._id.toString());
        dbProducts.push(p);
      });
    } else if (clientIds.length > 0) {
      // Strategy B: ONLY query by client_id if certificate has NO site specified
      const clientScopedProducts = await Product.find({
        $or: [
          { client_id: { $in: clientIds } },
          { 'client_id._id': { $in: clientIds } }
        ]
      })
        .populate('site_id', 'name est_name trading_name')
        .sort({ created_at: 1, _id: 1 })
        .lean();

      clientScopedProducts.forEach(p => {
        if (!seenProductIds.has(p._id.toString())) {
          seenProductIds.add(p._id.toString());
          dbProducts.push(p);
        }
      });
    }

    // Strategy C: Products explicitly linked to this certificate
    const certOrClauses = [];
    if (cert._id) certOrClauses.push({ certificate_id: cert._id.toString() });
    if (cert.certificate_number) certOrClauses.push({ certificate_id: cert.certificate_number });
    if (certOrClauses.length > 0) {
      const certLinkedQuery = { $or: certOrClauses };
      if (siteIds.length > 0) {
        certLinkedQuery.$and = [
          {
            $or: [
              { site_id: { $in: siteIds } },
              { 'site_id._id': { $in: siteIds } },
              { site_id: null },
              { site_id: { $exists: false } }
            ]
          }
        ];
      }
      const certLinked = await Product.find(certLinkedQuery)
        .populate('site_id', 'name est_name trading_name')
        .sort({ created_at: 1, _id: 1 })
        .lean();
      certLinked.forEach(p => {
        if (!seenProductIds.has(p._id.toString())) {
          seenProductIds.add(p._id.toString());
          dbProducts.push(p);
        }
      });
    }

    // 4. Fetch products from Application(s)
    let appProducts = [];
    const appIdsToQuery = [];
    if (cert.application_id) {
      const appIdVal = cert.application_id?._id || cert.application_id;
      appIdsToQuery.push(appIdVal.toString());
      if (mongoose.isValidObjectId(appIdVal.toString())) {
        appIdsToQuery.push(new mongoose.Types.ObjectId(appIdVal.toString()));
      }
    }

    // Direct products on populated cert.application_id
    if (cert.application_id?.products && Array.isArray(cert.application_id.products)) {
      appProducts.push(...cert.application_id.products);
    }

    // Search applications by application_id or site_id (or client_id ONLY if siteIds is empty)
    const appOrClauses = [];
    if (appIdsToQuery.length > 0) appOrClauses.push({ _id: { $in: appIdsToQuery } });
    if (siteIds.length > 0) {
      appOrClauses.push({ site_id: { $in: siteIds.map(s => s.toString()) } });
    } else if (clientIds.length > 0) {
      appOrClauses.push({ client_id: { $in: clientIds } });
    }

    if (appOrClauses.length > 0) {
      const matchedApps = await Application.find({ $or: appOrClauses })
        .select('products site_id site_name establishment_name')
        .lean();
      matchedApps.forEach(a => {
        if (Array.isArray(a.products)) {
          if (siteIds.length > 0 && a.site_id) {
            const aSiteStr = a.site_id.toString();
            if (!siteIds.map(s => s.toString()).includes(aSiteStr)) return;
          }
          appProducts.push(...a.products);
        }
      });
    }

    // 5. Fetch products from ApplicationLogsheet
    let logsheetProducts = [];
    const logsheetOrClauses = [];
    if (appIdsToQuery.length > 0) logsheetOrClauses.push({ application_id: { $in: appIdsToQuery } });
    if (siteIds.length > 0) {
      logsheetOrClauses.push({ site_id: { $in: siteIds } });
    } else if (clientIds.length > 0) {
      logsheetOrClauses.push({ client_id: { $in: clientIds } });
    }

    if (logsheetOrClauses.length > 0) {
      const logsheets = await ApplicationLogsheet.find({ $or: logsheetOrClauses })
        .select('products_list product_name site_id')
        .lean();
      logsheets.forEach(l => {
        if (siteIds.length > 0 && l.site_id) {
          const lSiteStr = l.site_id.toString();
          if (!siteIds.map(s => s.toString()).includes(lSiteStr)) return;
        }
        if (Array.isArray(l.products_list)) {
          logsheetProducts.push(...l.products_list);
        }
        if (l.product_name) {
          logsheetProducts.push({ name: l.product_name });
        }
      });
    }

    // 6. Check AddOnApplication for products
    try {
      const AddOnApplication = mongoose.model('AddOnApplication');
      const addOnOr = [];
      if (siteIds.length > 0) {
        addOnOr.push({ site_id: { $in: siteIds } });
      } else if (clientIds.length > 0) {
        addOnOr.push({ client_id: { $in: clientIds } });
      }
      if (addOnOr.length > 0) {
        const addOns = await AddOnApplication.find({ $or: addOnOr }).select('products site_id').lean();
        addOns.forEach(ao => {
          if (siteIds.length > 0 && ao.site_id) {
            const aoSiteStr = ao.site_id.toString();
            if (!siteIds.map(s => s.toString()).includes(aoSiteStr)) return;
          }
          if (Array.isArray(ao.products)) {
            logsheetProducts.push(...ao.products);
          }
        });
      }
    } catch (_) { }

    // 7. Check InitialProductApplication
    try {
      const InitialProductApplication = mongoose.model('InitialProductApplication');
      const ipOr = [];
      if (siteIds.length > 0) {
        ipOr.push({ site_id: { $in: siteIds } });
      } else if (clientIds.length > 0) {
        ipOr.push({ client_id: { $in: clientIds } });
      }
      if (ipOr.length > 0) {
        const ips = await InitialProductApplication.find({ $or: ipOr }).select('product site_id').lean();
        ips.forEach(ip => {
          if (siteIds.length > 0 && ip.site_id) {
            const ipSiteStr = ip.site_id.toString();
            if (!siteIds.map(s => s.toString()).includes(ipSiteStr)) return;
          }
          if (ip.product?.name) {
            logsheetProducts.push(ip.product);
          }
        });
      }
    } catch (_) { }

    // 8. Build unified product catalog (preserving all products, allowing duplicate names/codes)
    const productMap = new Map();

    const findExistingKey = (p) => {
      const pId = p._id ? p._id.toString() : (p.id ? String(p.id) : '');
      if (!pId) return null;

      for (const [k, existing] of productMap.entries()) {
        const existingId = existing.id ? String(existing.id) : '';
        // Only deduplicate if exact same database document ID
        if (existingId && pId === existingId) {
          return k;
        }
      }
      return null;
    };

    const addProduct = (p, source = 'site_product') => {
      if (!p) return;
      // If certificate is assigned to a specific site, reject products belonging to other sites!
      if (siteIds.length > 0 && p.site_id) {
        const pSiteStr = (p.site_id._id ? p.site_id._id.toString() : p.site_id.toString());
        const validSiteStrs = siteIds.map(s => s.toString());
        if (!validSiteStrs.includes(pSiteStr)) {
          return; // Skip product that belongs to another site!
        }
      }

      const name = (p.name || p.title || p.product_name || '').trim();
      if (!name) return;
      const code = (p.code || p.barcode || '').trim();

      const existingKey = findExistingKey(p);

      if (!existingKey) {
        const newKey = p._id ? `id_${p._id}` : `prod_${productMap.size}_${Math.random().toString(36).substr(2, 6)}`;
        productMap.set(newKey, {
          id: p._id ? p._id.toString() : (p.id || `gen_${Math.random().toString(36).substr(2, 9)}`),
          name,
          code: code,
          category: p.category || 'Halal Certified',
          product_type: p.product_type || p.type || 'Processed',
          description: p.description || '',
          barcode: p.barcode || p.code || '',
          source,
          status: p.status || 'active',
          site_id: p.site_id || siteId || null
        });
      } else {
        const existing = productMap.get(existingKey);
        if (!existing.code && code) existing.code = code;
        if (!existing.category && p.category) existing.category = p.category;
        if (!existing.description && p.description) existing.description = p.description;
        if (!existing.barcode && p.barcode) existing.barcode = p.barcode;
      }
    };

    // Add in priority order: Database products, Logsheet, Application, Certificate details
    dbProducts.forEach(p => addProduct(p, 'site_inventory'));
    logsheetProducts.forEach(p => addProduct(p, 'logsheet'));
    appProducts.forEach(p => addProduct(p, 'application'));

    // Only add cert.product_details / products_covered if no site-scoped db products exist,
    // preventing old/foreign products recorded on the certificate from polluting the site catalog
    if (dbProducts.length === 0) {
      if (Array.isArray(cert.product_details)) {
        cert.product_details.forEach(p => addProduct(p, 'certificate'));
      }
      if (Array.isArray(cert.products_covered)) {
        cert.products_covered.forEach(p => {
          if (typeof p === 'string') addProduct({ name: p }, 'certificate');
          else if (typeof p === 'object') addProduct(p, 'certificate');
        });
      }
    }

    const allSiteProducts = Array.from(productMap.values());


    res.json({
      success: true,
      client: {
        id: clientId,
        company_name: cert.company_name || clientUser?.company_name || clientUser?.full_name || 'Client Company',
        full_name: clientUser?.full_name || '',
        email: clientUser?.email || '',
        phone: clientUser?.phone || '',
        address: cert.company_address || clientUser?.address || ''
      },
      site: siteDoc ? {
        id: siteDoc._id,
        name: siteDoc.name || siteDoc.trading_name || siteDoc.est_name || 'Manufacturing Site',
        address: siteDoc.address_1 || siteDoc.address || cert.manufacturing_address || ''
      } : (siteId ? { id: siteId, name: cert.application_id?.site_name || 'Manufacturing Site', address: cert.manufacturing_address || '' } : null),
      site_id: siteId,
      products: allSiteProducts,
      current_selected_details: cert.product_details || [],
      current_selected_names: cert.products_covered || []
    });
  } catch (err) {
    console.error('Error fetching certificate site products:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET single certificate
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const data = await Certificate.findById(req.params.id)
      .populate('site_id')
      .populate('application_id')
      .populate('created_by', 'full_name email role')
      .populate('reviewed_by', 'full_name email role')
      .populate('issued_by', 'full_name email role');

    if (!data) return res.status(404).json({ error: 'Certificate not found' });

    // Client authorization check (all admin roles are permitted)
    if (!isAdminUser(req.user, req)) {
      const allowedClientIds = [req.user._id.toString()];
      if (req.user.parent_client_id) allowedClientIds.push(req.user.parent_client_id.toString());
      if (!allowedClientIds.includes(data.client_id) || data.status === 'under_review' || data.status === 'draft') {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    // Resolve client user details
    let clientUser = null;
    if (data.client_id) {
      if (mongoose.isValidObjectId(data.client_id)) {
        clientUser = await User.findById(data.client_id).select('-password');
      } else {
        clientUser = await User.findOne({
          $or: [
            { _id: data.client_id },
            { email: data.client_id },
            { company_name: data.company_name }
          ]
        }).select('-password');
      }
    }

    let addOnDoc = null;
    if (!clientUser && data.application_id) {
      const appDoc = await Application.findById(data.application_id).populate('client_id');
      if (appDoc?.client_id && typeof appDoc.client_id === 'object') {
        clientUser = appDoc.client_id;
      } else {
        addOnDoc = await AddOnApplication.findById(data.application_id).populate('client_id');
        if (addOnDoc?.client_id && typeof addOnDoc.client_id === 'object') {
          clientUser = addOnDoc.client_id;
        }
      }
    }

    // Resolve site details if not populated directly on certificate
    let siteData = data.site_id;
    if (!siteData && data.application_id) {
      const sId = data.application_id.site_id;
      if (sId && mongoose.isValidObjectId(sId)) {
        siteData = await Site.findById(sId);
      } else {
        if (!addOnDoc) addOnDoc = await AddOnApplication.findById(data.application_id);
        if (addOnDoc?.site_id && mongoose.isValidObjectId(addOnDoc.site_id)) {
          siteData = await Site.findById(addOnDoc.site_id);
        }
      }
    }

    res.json({ data, client: clientUser, site: siteData });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create certificate (defaults to under_review for QA and correction)
router.post('/', authenticateToken, requireAdmin, requireFinalInvoicePaidForCertificate, upload.single('certificate_file'), async (req, res) => {
  try {
    const {
      client_id,
      application_id,
      logsheet_id,
      site_id,
      certificate_type,
      company_name,
      company_address,
      manufacturing_address,
      scope,
      product_category,
      issue_date,
      expiry_date,
      audit_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      products_covered,
      product_details,
      certificate_number,
      status: reqStatus,
      review_notes
    } = req.body;

    let resolvedAppId = null;
    let resolvedLogsheetId = (req.body.logsheet_id && mongoose.isValidObjectId(req.body.logsheet_id)) ? req.body.logsheet_id : null;
    let resolvedExtApp = null;

    if (application_id && application_id !== 'undefined' && application_id !== 'null' && application_id !== 'direct' && mongoose.isValidObjectId(application_id)) {
      const foundApp = await Application.findById(application_id);
      if (foundApp) {
        resolvedAppId = foundApp._id;
      } else {
        const foundAddOn = await AddOnApplication.findById(application_id);
        if (foundAddOn) {
          resolvedAppId = foundAddOn._id;
        } else {
          const foundExt = await ExtensionApplication.findById(application_id);
          if (foundExt) {
            resolvedAppId = foundExt._id;
            resolvedExtApp = foundExt;
          } else {
            // Check if application_id is actually a logsheet ID
            const foundLog = await ApplicationLogsheet.findById(application_id);
            if (foundLog) {
              resolvedLogsheetId = foundLog._id;
              if (foundLog.application_id) resolvedAppId = foundLog.application_id;
              else if (foundLog.addon_application_id) resolvedAppId = foundLog.addon_application_id;
            }
          }
        }
      }
    }

    if (!resolvedExtApp && req.body.extension_application_id && mongoose.isValidObjectId(req.body.extension_application_id)) {
      resolvedExtApp = await ExtensionApplication.findById(req.body.extension_application_id);
      if (resolvedExtApp && !resolvedAppId) resolvedAppId = resolvedExtApp._id;
    }

    if (resolvedExtApp) {
      if (!resolvedLogsheetId && resolvedExtApp.logsheet_id) resolvedLogsheetId = resolvedExtApp.logsheet_id;
    }

    let resolvedSiteId = (site_id && mongoose.isValidObjectId(site_id)) ? site_id : null;
    if (!resolvedSiteId && resolvedAppId) {
      const appForSite = await Application.findById(resolvedAppId).select('site_id');
      if (appForSite?.site_id) {
        resolvedSiteId = appForSite.site_id;
      } else {
        const addOnForSite = await AddOnApplication.findById(resolvedAppId).select('site_id certificate_id');
        if (addOnForSite?.site_id) {
          resolvedSiteId = addOnForSite.site_id;
        } else if (addOnForSite?.certificate_id) {
          const linkedCert = await Certificate.findById(addOnForSite.certificate_id).select('site_id');
          if (linkedCert?.site_id) resolvedSiteId = linkedCert.site_id;
        }
      }
    }
    if (!resolvedSiteId && resolvedLogsheetId) {
      const logForSite = await ApplicationLogsheet.findById(resolvedLogsheetId).select('site_id client_id');
      if (logForSite?.site_id) {
        resolvedSiteId = logForSite.site_id;
      }
    }
    if (!resolvedSiteId && resolvedExtApp?.site_id) {
      resolvedSiteId = resolvedExtApp.site_id;
    }

    let resolvedClientId = (client_id && mongoose.isValidObjectId(client_id)) ? String(client_id) : null;
    if (!resolvedClientId && resolvedLogsheetId) {
      const logForClient = await ApplicationLogsheet.findById(resolvedLogsheetId).select('client_id');
      if (logForClient?.client_id) {
        resolvedClientId = String(logForClient.client_id);
      }
    }
    if (!resolvedClientId && resolvedAppId) {
      const appForClient = await Application.findById(resolvedAppId).select('client_id');
      if (appForClient?.client_id) {
        resolvedClientId = String(appForClient.client_id);
      }
    }
    if (!resolvedClientId && resolvedExtApp?.client_id) {
      resolvedClientId = String(resolvedExtApp.client_id);
    }

    if (!resolvedSiteId && resolvedClientId) {
      const existingSite = await Site.findOne({ client_id: resolvedClientId });
      if (existingSite) {
        resolvedSiteId = existingSite._id;
      } else {
        try {
          const newSite = new Site({
            client_id: resolvedClientId,
            name: company_name || 'Main Facility',
            address_1: manufacturing_address || company_address || 'Main Facility'
          });
          await newSite.save();
          resolvedSiteId = newSite._id;
        } catch (_) {}
      }
    }

    if (!resolvedSiteId) {
      return res.status(400).json({ error: 'Site selection is compulsory. A certificate must be issued for a specific site.' });
    }

    let companyForId = company_name || 'HFA';
    let cUser = null;
    if (resolvedClientId) {
      cUser = await User.findById(resolvedClientId);
      if (cUser) {
        companyForId = company_name || cUser.company_name || cUser.full_name || 'HFA';
      }
    }

    let isAddOn = req.body.is_add_on === true || req.body.is_add_on === 'true' ||
      (certificate_type && (certificate_type.toLowerCase().includes('add') || certificate_type.toLowerCase().includes('addon')));

    if (!isAddOn && resolvedAppId) {
      try {
        const foundAddOn = await AddOnApplication.findById(resolvedAppId).select('_id application_number');
        if (foundAddOn) {
          isAddOn = true;
        } else {
          const foundApp = await Application.findById(resolvedAppId).select('application_number application_type is_add_on');
          if (foundApp && (foundApp.is_add_on || foundApp.application_type === 'addon' || foundApp.application_type === 'add-on' || foundApp.application_number?.includes('-AD-') || foundApp.application_number?.startsWith('ADD-'))) {
            isAddOn = true;
          }
        }
      } catch (_) { }
    }

    const certTypeCode = (certificate_type && certificate_type.toLowerCase().includes('surv'))
      ? 'SU'
      : (isAddOn
        ? 'AD'
        : ((certificate_type && certificate_type.toLowerCase().includes('renew'))
          ? 'RE'
          : ((certificate_type && certificate_type.toLowerCase().includes('ext')) ? 'EX' : 'NE')));
    let certNo = certificate_number || generateHfaId(companyForId, certTypeCode);
    if (isAddOn && certNo && certNo.includes('-NE-')) {
      certNo = certNo.replace('-NE-', '-AD-');
    }

    let parsedProducts = [];
    if (Array.isArray(products_covered)) {
      parsedProducts = products_covered;
    } else if (typeof products_covered === 'string') {
      try {
        const jsonParsed = JSON.parse(products_covered);
        parsedProducts = Array.isArray(jsonParsed) ? jsonParsed : products_covered.split(',').map(p => p.trim()).filter(Boolean);
      } catch (e) {
        parsedProducts = products_covered.split(',').map(p => p.trim()).filter(Boolean);
      }
    }

    let parsedProductDetails = [];
    if (Array.isArray(product_details)) {
      parsedProductDetails = product_details;
    } else if (typeof product_details === 'string') {
      try {
        parsedProductDetails = JSON.parse(product_details);
      } catch (e) {
        parsedProductDetails = parsedProducts.map((p) => ({
          name: typeof p === 'string' ? p : (p.name || p.title),
          code: typeof p === 'object' && p.code ? p.code : '',
          description: typeof p === 'object' && p.description ? p.description : '',
          category: 'Halal Certified',
          barcode: ''
        }));
      }
    }

    let app = null;
    let addOnApp = null;
    if (application_id) {
      app = await Application.findById(application_id);
      if (!app) {
        addOnApp = await AddOnApplication.findById(application_id);
      }
    }

    const isSurvApp = Boolean(
      req.body.is_surveillance ||
      String(certificate_type || '').toUpperCase().includes('SURVEILLANCE') ||
      String(app?.application_type || '').toLowerCase().includes('surveillance') ||
      String(app?.type || '').toLowerCase().includes('surveillance') ||
      Boolean(app?.is_surveillance) ||
      String(app?.application_number || '').includes('-SU-') ||
      String(app?.category || '').toLowerCase().includes('surveillance') ||
      String(certNo || '').includes('-SU-')
    );

    let resolvedScheme = certificate_type;
    if (isSurvApp) {
      resolvedScheme = 'SURVEILLANCE LETTER';
    } else if (!resolvedScheme) {
      if (app?.category?.toLowerCase().includes('cosmetic')) resolvedScheme = 'Cosmetics';
      else if (app?.category?.toLowerCase().includes('meat') && !app?.category?.toLowerCase().includes('non')) resolvedScheme = 'HFA Scheme (meat)';
      else if (app?.category?.toLowerCase().includes('gso') || app?.category?.toLowerCase().includes('uae')) resolvedScheme = 'GSO non-meat';
      else resolvedScheme = 'HFA Scheme (meat)';
    }

    let resolvedCompanyName = (company_name || cUser?.company_name || app?.establishment_name || addOnApp?.contact_name || '').trim();
    let resolvedCompanyAddress = (company_address || cUser?.address || app?.establishment_address || '').trim();
    let resolvedManufacturingAddress = (manufacturing_address !== undefined && manufacturing_address !== null)
      ? String(manufacturing_address).trim()
      : (app?.manufacturer_address || '').trim();
    let resolvedScope = (scope || app?.scope || '').trim();
    let resolvedProductCategory = (req.body.product_category || product_category || resolvedScope || '').trim();

    let certificate_url = null;
    let is_custom_upload = false;
    let uploaded_filename = null;

    if (req.file) {
      certificate_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'certificates');
      is_custom_upload = true;
      uploaded_filename = req.file.originalname;
    } else {
      // Check if existing certificate draft already has an admin-uploaded custom PDF
      let existingDraftCert = null;
      if (resolvedAppId) {
        existingDraftCert = await Certificate.findOne({ application_id: resolvedAppId, status: { $in: ['under_review', 'draft'] } });
      } else if (resolvedLogsheetId) {
        existingDraftCert = await Certificate.findOne({ logsheet_id: resolvedLogsheetId, status: { $in: ['under_review', 'draft'] } });
      }

      if (existingDraftCert?.is_custom_upload && existingDraftCert?.certificate_url) {
        console.log(`[Certificate] Preserving existing custom uploaded PDF for cert ${existingDraftCert.certificate_number}`);
        certificate_url = existingDraftCert.certificate_url;
        is_custom_upload = true;
        uploaded_filename = existingDraftCert.uploaded_filename;
      } else {
        // Auto-generate initial PDF preview
        try {
          const productCategories = (parsedProductDetails.length > 0 ? parsedProductDetails : parsedProducts).map((p) => ({
            code: typeof p === 'object' && p.code ? p.code : '',
            name: typeof p === 'string' ? p : (p.name || p.title || p.description),
            description: typeof p === 'object' ? (p.description || p.name) : p
          }));
          const rawTableCols = parseInt(req.body.product_table_columns || req.body.table_layout || req.body.productTableColumns || req.body.tableLayout, 10);
          const resolvedTableCols = (rawTableCols >= 1 && rawTableCols <= 3) ? rawTableCols : undefined;

          const filename = `${certNo}.pdf`;
          const s3Key = generateS3Key('certificates', filename);
          const certPath = getS3PathFromKey(s3Key);
          const fullCertUrl = resolveCertificateUrl(certPath);

          const pdfBuffer = await generateCertificate({
            certificateType: resolvedScheme,
            businessName: resolvedCompanyName,
            businessAddress: resolvedCompanyAddress,
            manufacturerAddress: resolvedManufacturingAddress,
            certificateNumber: certNo,
            scopeOfCertification: resolvedScope,
            productCategory: req.body.product_category || resolvedScope,
            productCategories,
            products: productCategories,
            productTableColumns: resolvedTableCols,
            issueDate: issue_date || new Date(),
            expiryDate: expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
            auditDate: audit_date || certification_start_date || issue_date || new Date(),
            certificationStartDate: certification_start_date || issue_date || new Date(),
            currentCycleStartDate: current_cycle_start_date || issue_date || new Date(),
            originalCycleStartDate: original_cycle_start_date || issue_date || new Date(),
            certificate_url: fullCertUrl
          });
          certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);
        } catch (genErr) {
          console.warn('Initial PDF auto-generation in POST /certificates warning:', genErr.message);
        }
      }
    }

    // Certificates must always go to Review Certification page first
    const initialStatus = 'under_review';
    const rawTableCols = parseInt(req.body.product_table_columns || req.body.table_layout || req.body.productTableColumns || req.body.tableLayout, 10);
    const resolvedTableCols = (rawTableCols >= 1 && rawTableCols <= 3) ? rawTableCols : undefined;

    const isDirect = !resolvedAppId || req.body.is_direct_issuance === true || req.body.is_direct_issuance === 'true';

    let certificate = null;
    if (resolvedAppId) {
      certificate = await Certificate.findOne({ application_id: resolvedAppId, status: { $in: ['under_review', 'draft'] } });
    } else if (resolvedLogsheetId) {
      certificate = await Certificate.findOne({ logsheet_id: resolvedLogsheetId, status: { $in: ['under_review', 'draft'] } });
    }

    // Ensure certNo is strictly unique across the database
    let finalCertNo = certNo;
    let existingWithNumber = await Certificate.findOne({ certificate_number: finalCertNo });
    if (existingWithNumber) {
      if (certificate && existingWithNumber._id.equals(certificate._id)) {
        // Same document, no collision
      } else if (!certificate && resolvedAppId && String(existingWithNumber.application_id) === String(resolvedAppId)) {
        // It's the existing certificate record for this application
        certificate = existingWithNumber;
      } else if (!certificate && resolvedLogsheetId && String(existingWithNumber.logsheet_id) === String(resolvedLogsheetId)) {
        // It's the existing certificate record for this logsheet
        certificate = existingWithNumber;
      } else {
        // Collision with another certificate (e.g. from an old certificate during renewal)
        let attempts = 0;
        while (existingWithNumber && attempts < 15) {
          finalCertNo = generateHfaId(companyForId, certTypeCode);
          existingWithNumber = await Certificate.findOne({ certificate_number: finalCertNo });
          attempts++;
        }
      }
    }

    if (certificate) {
      certificate.certificate_number = finalCertNo;
      certificate.client_id = resolvedClientId || client_id || certificate.client_id;
      if (resolvedAppId) certificate.application_id = resolvedAppId;
      if (resolvedLogsheetId) certificate.logsheet_id = resolvedLogsheetId;
      certificate.site_id = resolvedSiteId || certificate.site_id;
      certificate.certificate_type = resolvedScheme;
      certificate.company_name = resolvedCompanyName;
      certificate.company_address = resolvedCompanyAddress;
      certificate.manufacturing_address = resolvedManufacturingAddress;
      certificate.scope = resolvedScope;
      certificate.product_category = resolvedProductCategory;
      certificate.issue_date = issue_date || certificate.issue_date;
      certificate.expiry_date = expiry_date || certificate.expiry_date;
      certificate.audit_date = audit_date || certification_start_date || certificate.audit_date || certificate.certification_start_date;
      certificate.certification_start_date = certification_start_date || certificate.certification_start_date;
      certificate.current_cycle_start_date = current_cycle_start_date || certificate.current_cycle_start_date;
      certificate.original_cycle_start_date = original_cycle_start_date || certificate.original_cycle_start_date;
      certificate.products_covered = parsedProducts;
      certificate.product_details = parsedProductDetails;
      if (resolvedTableCols) certificate.product_table_columns = resolvedTableCols;
      if (certificate_url) certificate.certificate_url = certificate_url;
      if (is_custom_upload) {
        certificate.is_custom_upload = true;
        certificate.uploaded_filename = uploaded_filename;
      }
      certificate.status = initialStatus;
      certificate.review_notes = review_notes || certificate.review_notes;
      certificate.is_add_on = isAddOn;
      certificate.is_extension = Boolean(req.body.is_extension || resolvedExtApp);
      if (resolvedExtApp) certificate.extension_application_id = resolvedExtApp._id;
      certificate.is_direct_issuance = isDirect;
      certificate.updated_at = new Date();
    } else {
      certificate = new Certificate({
        certificate_number: finalCertNo,
        client_id: resolvedClientId || client_id || 'DIRECT',
        application_id: resolvedAppId || undefined,
        logsheet_id: resolvedLogsheetId || undefined,
        extension_application_id: resolvedExtApp ? resolvedExtApp._id : (req.body.extension_application_id || undefined),
        site_id: resolvedSiteId,
        certificate_type: resolvedScheme,
        company_name: resolvedCompanyName,
        company_address: resolvedCompanyAddress,
        manufacturing_address: resolvedManufacturingAddress,
        scope: resolvedScope,
        product_category: resolvedProductCategory,
        issue_date: issue_date || new Date(),
        expiry_date: expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        audit_date: audit_date || certification_start_date || issue_date || new Date(),
        certification_start_date: certification_start_date || issue_date || new Date(),
        current_cycle_start_date: current_cycle_start_date || issue_date || new Date(),
        original_cycle_start_date: original_cycle_start_date || issue_date || new Date(),
        products_covered: parsedProducts,
        product_details: parsedProductDetails,
        product_table_columns: resolvedTableCols || 2,
        certificate_url,
        is_custom_upload,
        uploaded_filename,
        status: initialStatus,
        is_add_on: isAddOn,
        is_extension: Boolean(req.body.is_extension || resolvedExtApp),
        is_direct_issuance: isDirect,
        created_by: req.user._id,
        review_notes: review_notes || ''
      });
    }

    let data;
    try {
      data = await certificate.save();
    } catch (saveErr) {
      if (saveErr.code === 11000 || (saveErr.message && saveErr.message.includes('E11000'))) {
        // Fallback: generate a completely fresh random ID if a race condition occurred
        certificate.certificate_number = generateHfaId(companyForId, certTypeCode);
        data = await certificate.save();
      } else {
        throw saveErr;
      }
    }

    if (addOnApp) {
      addOnApp.certificate_id = data._id;
      await addOnApp.save();
    }

    if (resolvedExtApp) {
      resolvedExtApp.certificate_id = data._id;
      resolvedExtApp.certificate_number = data.certificate_number;
      await resolvedExtApp.save();
    }

    res.status(201).json({
      success: true,
      message: 'Certificate created and ready for review',
      data
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper function to perform issuance actions (email, notifications, status updates, superseding)
async function performCertificateIssuance({ certificate, application_id, client_id, site_id, certNo, user }) {
  // Auto-promote company lifecycle category to 'certified' once an active certificate is issued
  if (client_id && mongoose.Types.ObjectId.isValid(String(client_id))) {
    await User.updateOne(
      { _id: client_id },
      { $set: { company_category: 'certified' } }
    ).catch(() => {});
  }

  // If this is a renewal application, mark the old certificate as renewed
  const app = await Application.findById(application_id);
  const isRen = app && (
    String(app.application_type || '').toLowerCase().includes('renewal') ||
    String(app.type || '').toLowerCase().includes('renewal') ||
    Boolean(app.is_renewal) ||
    Boolean(app.renewed_certificate_id) ||
    String(app.application_number || '').includes('-RE-') ||
    String(app.category || '').toLowerCase().includes('renewal')
  );
  if (app && (isRen || app.renewed_certificate_id)) {
    const oldCertId = app.renewed_certificate_id || (await Certificate.findOne({
      site_id: app.site_id,
      client_id,
      _id: { $ne: certificate._id },
      status: { $in: ['active', 'expired'] }
    }).sort({ expiry_date: -1 }))?._id;

    if (oldCertId) {
      await Certificate.findByIdAndUpdate(oldCertId, {
        status: 'renewed',
        is_renewed: true,
        renewed_by: certificate._id,
        updated_at: new Date()
      });
    }
  }

  // When a certificate is issued for a site, mark all previous certificates for that site as superseded / inactive
  const siteFilter = [];
  if (site_id) {
    siteFilter.push({ site_id });
    if (mongoose.Types.ObjectId.isValid(site_id)) {
      siteFilter.push({ site_id: new mongoose.Types.ObjectId(site_id) });
    }
  }
  if (certificate.site_name && certificate.site_name.trim()) {
    siteFilter.push({ site_name: certificate.site_name.trim() });
  }
  if (certificate.establishment_name && certificate.establishment_name.trim()) {
    siteFilter.push({ establishment_name: certificate.establishment_name.trim() });
  }
  if (application_id) {
    siteFilter.push({ application_id });
  }
  if (siteFilter.length === 0 && client_id) {
    siteFilter.push({ client_id: client_id.toString() });
  }

  if (siteFilter.length > 0) {
    await Certificate.updateMany(
      {
        _id: { $ne: certificate._id },
        $or: siteFilter,
        status: { $in: ['active', 'draft', 'under_review'] }
      },
      {
        $set: {
          status: 'inactive',
          is_renewed: true,
          superseded_by: certificate._id,
          updated_at: new Date()
        }
      }
    );
  }

  // Update application status to certificate_issued with statusHistory entry
  if (application_id) {
    const standardApp = await Application.findById(application_id);
    if (standardApp) {
      await Application.findByIdAndUpdate(application_id, {
        status: 'certificate_issued',
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: 'certificate_issued',
            changedAt: new Date(),
            changedBy: user?._id || user,
            note: `Certificate issued and approved: ${certNo}`,
          }
        }
      });

      // Mark associated application logsheets as Completed so they leave Waiting for Certificate
      try {
        await ApplicationLogsheet.updateMany(
          { application_id },
          { $set: { status: 'Completed', updated_at: new Date() } }
        );
      } catch (e) {
        console.error('Error updating logsheets to Completed on certificate issuance:', e);
      }
    } else {
      const addOnApp = await AddOnApplication.findById(application_id);
      if (addOnApp) {
        addOnApp.status = 'completed';
        addOnApp.certificate_id = certificate._id;
        addOnApp.statusHistory = addOnApp.statusHistory || [];
        addOnApp.statusHistory.push({
          status: 'completed',
          changedAt: new Date(),
          changedBy: user?._id || user,
          note: `Certificate issued and approved: ${certNo}`
        });
        await addOnApp.save();

        try {
          await ApplicationLogsheet.updateMany(
            {
              $or: [
                { addon_application_id: application_id },
                { application_id },
                { source_type: 'addon_application', addon_application_id: application_id }
              ]
            },
            { $set: { status: 'Completed', updated_at: new Date() } }
          );
        } catch (e) {
          console.error('Error updating add-on logsheets on certificate issuance:', e);
        }
      } else {
        const extApp = await ExtensionApplication.findById(application_id || certificate.extension_application_id);
        if (extApp) {
          extApp.status = 'extension_approved';
          extApp.certificate_id = certificate._id;
          extApp.certificate_number = certNo;
          extApp.extended_until = certificate.expiry_date;
          extApp.expiry_date = certificate.expiry_date;
          extApp.statusHistory = extApp.statusHistory || [];
          extApp.statusHistory.push({
            status: 'extension_approved',
            changedAt: new Date(),
            changedBy: user?._id || user,
            note: `Extension Certificate Approved & Issued: ${certNo}`
          });
          await extApp.save();

          try {
            await ExtensionLogsheet.updateMany(
              { extension_application_id: extApp._id },
              { $set: { status: 'Approved', updated_at: new Date() } }
            );
          } catch (e) {
            console.error('Error updating extension logsheet on certificate issuance:', e);
          }
        }
      }
    }
  }

  // Mark specific logsheet as Completed if issued from a logsheet
  if (certificate.logsheet_id) {
    try {
      await ApplicationLogsheet.findByIdAndUpdate(certificate.logsheet_id, {
        $set: { status: 'Completed', updated_at: new Date() }
      });
    } catch (e) {
      console.error('Error updating logsheet_id to Completed:', e);
    }
  }

  // Sync products covered to Product collection (match by ID or case-insensitive name so codeless products are not duplicated)
  try {
    const escapeSyncRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prodsToSync = (certificate.product_details && certificate.product_details.length > 0)
      ? certificate.product_details
      : (certificate.products_covered || []).map(p => (typeof p === 'string' ? { name: p } : p));

    for (const prod of prodsToSync) {
      const prodName = typeof prod === 'string' ? prod.trim() : (prod.name || prod.product_name || prod.title || '').trim();
      if (!prodName) continue;
      const prodCode = typeof prod === 'object' ? (prod.code || prod.barcode || '').trim() : '';
      const isAutoPlaceholderCode = /^PRD-\d+$/i.test(prodCode);
      const prodDesc = typeof prod === 'object' ? (prod.description || '') : '';
      const prodCategory = typeof prod === 'object' ? (prod.category || 'Halal Certified') : 'Halal Certified';
      const prodType = typeof prod === 'object' ? (prod.product_type || 'Processed') : 'Processed';
      const prodId = typeof prod === 'object' ? (prod._id || prod.id || prod._sourceId) : null;

      let existingProd = null;
      if (prodId && mongoose.isValidObjectId(String(prodId))) {
        existingProd = await Product.findOne({ _id: prodId, client_id });
      }
      if (!existingProd) {
        const nameRegex = new RegExp(`^${escapeSyncRegex(prodName)}$`, 'i');
        if (site_id) {
          existingProd = await Product.findOne({ client_id, site_id, name: nameRegex });
        }
        if (!existingProd) {
          existingProd = await Product.findOne({ client_id, name: nameRegex });
        }
      }

      if (existingProd) {
        existingProd.certificate_id = certificate._id.toString();
        if (site_id) existingProd.site_id = site_id;
        if (prodCode && !isAutoPlaceholderCode) existingProd.code = prodCode;
        if (prodCategory) existingProd.category = prodCategory;
        if (prodType) existingProd.product_type = prodType;
        if (prodDesc) existingProd.description = prodDesc;
        existingProd.status = 'active';
        existingProd.updated_at = new Date();
        await existingProd.save();
      } else {
        await Product.create({
          client_id,
          site_id: site_id || undefined,
          certificate_id: certificate._id.toString(),
          name: prodName,
          code: isAutoPlaceholderCode ? '' : prodCode,
          category: prodCategory,
          product_type: prodType,
          description: prodDesc,
          status: 'active',
          updated_at: new Date()
        });
      }
    }
  } catch (syncErr) {
    console.warn('[Certificate] Product sync warning during issuance:', syncErr.message);
  }

  // Notify client
  if (client_id) {
    await createNotification(
      client_id,
      '🏅 Certificate Issued',
      `Your Halal Certification certificate (${certNo}) has been issued. Please log in to download it.`,
      'success',
      '/certificates'
    );

    // Send email
    const client = await User.findById(client_id);
    if (client && client.email) {
      try {
        await sendEmail({
          to: client.email,
          subject: `🏅 Your Halal Certificate is Ready – ${certNo}`,
          html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:32px;background:#f9fafb">
              <div style="background:linear-gradient(135deg,#15803d,#166534);border-radius:12px;padding:32px;text-align:center;margin-bottom:24px">
                <h1 style="color:white;margin:0">🏅 Certificate Issued</h1>
                <p style="color:#bbf7d0;margin:8px 0 0">Halal Food Authority</p>
              </div>
              <div style="background:white;border-radius:12px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,0.1)">
                <h2 style="color:#1e293b;margin-top:0">Congratulations, ${client.company_name || client.full_name}!</h2>
                <p style="color:#475569;line-height:1.6">Your official Halal Certificate has been approved and issued by the Halal Food Authority.</p>
                <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:16px;margin:24px 0">
                  <p style="margin:0;color:#15803d;font-weight:bold">Certificate Number: ${certNo}</p>
                </div>
                <p style="color:#475569;line-height:1.6">You can view and download your official certificate PDF anytime from your client portal under <strong>Certificates</strong>.</p>
              </div>
            </div>
          `
        });
      } catch (emailErr) {
        console.error('Failed to send certificate email:', emailErr);
      }
    }
  }
}

// PUT /api/certificates/:id (Update certificate details during review)
router.put('/:id', authenticateToken, requireReviewCertificatePrivilege, upload.single('certificate_file'), async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const {
      certificate_number,
      certificate_type,
      company_name,
      company_address,
      manufacturing_address,
      scope,
      issue_date,
      expiry_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      products_covered,
      product_details,
      review_notes,
      status
    } = req.body;

    if (certificate_number) cert.certificate_number = certificate_number;
    if (certificate_type) cert.certificate_type = certificate_type;
    if (company_name) cert.company_name = company_name;
    if (company_address) cert.company_address = company_address;
    if (manufacturing_address !== undefined) cert.manufacturing_address = (manufacturing_address || '').trim();
    if (scope) cert.scope = scope;
    if (issue_date) cert.issue_date = issue_date;
    if (expiry_date) cert.expiry_date = expiry_date;
    if (req.body.audit_date !== undefined) cert.audit_date = req.body.audit_date;
    else if (certification_start_date) cert.audit_date = certification_start_date;
    if (certification_start_date) cert.certification_start_date = certification_start_date;
    if (current_cycle_start_date) cert.current_cycle_start_date = current_cycle_start_date;
    if (original_cycle_start_date) cert.original_cycle_start_date = original_cycle_start_date;
    if (review_notes !== undefined) cert.review_notes = review_notes;
    if (status) cert.status = status;
    if (req.body.is_add_on !== undefined) {
      cert.is_add_on = req.body.is_add_on === true || req.body.is_add_on === 'true';
    }
    if (req.body.product_table_columns !== undefined) {
      cert.product_table_columns = Number(req.body.product_table_columns);
    }

    if (products_covered) {
      if (Array.isArray(products_covered)) {
        cert.products_covered = products_covered;
      } else if (typeof products_covered === 'string') {
        try {
          const parsed = JSON.parse(products_covered);
          cert.products_covered = Array.isArray(parsed) ? parsed : products_covered.split(',').map(p => p.trim()).filter(Boolean);
        } catch (e) {
          cert.products_covered = products_covered.split(',').map(p => p.trim()).filter(Boolean);
        }
      }
    }

    if (product_details) {
      if (Array.isArray(product_details)) {
        cert.product_details = product_details;
      } else if (typeof product_details === 'string') {
        try {
          cert.product_details = JSON.parse(product_details);
        } catch (e) {
          // keep existing
        }
      }
    }

    if (req.file) {
      const newUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'certificates');
      cert.certificate_url = newUrl;
      cert.is_custom_upload = true;
      cert.uploaded_filename = req.file.originalname;
    }

    if (req.body.certificate_url !== undefined && req.body.certificate_url) {
      cert.certificate_url = req.body.certificate_url;
    }
    if (req.body.is_custom_upload !== undefined) {
      cert.is_custom_upload = req.body.is_custom_upload === true || req.body.is_custom_upload === 'true';
    }
    if (req.body.uploaded_filename !== undefined) {
      cert.uploaded_filename = req.body.uploaded_filename;
    }

    cert.updated_at = new Date();
    await cert.save();

    res.json({ success: true, message: 'Certificate updated successfully', data: cert });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/certificates/:id/regenerate (Regenerate PDF with updated reviewer values)
router.post('/:id/regenerate', authenticateToken, requireReviewCertificatePrivilege, async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const {
      company_name,
      company_address,
      manufacturing_address,
      scope,
      product_category,
      issue_date,
      expiry_date,
      audit_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      products_covered,
      product_details,
      certificate_type,
      certificate_number,
      preview_only
    } = req.body;

    const isPreviewOnly = preview_only === true || preview_only === 'true';

    // Build effective values without mutating/saving the DB document when preview_only is true
    const effCertNumber = certificate_number || cert.certificate_number;
    const effCertType = certificate_type || cert.certificate_type;
    const effCompanyName = company_name || cert.company_name;
    const effCompanyAddress = company_address !== undefined ? company_address : cert.company_address;
    const effMfgAddress = manufacturing_address !== undefined ? (manufacturing_address || '').trim() : cert.manufacturing_address;
    const effScope = product_category || scope || cert.scope;
    const effIssueDate = issue_date || cert.issue_date;
    const effExpiryDate = expiry_date || cert.expiry_date;
    const effAuditDate = audit_date !== undefined ? audit_date : (certification_start_date || cert.audit_date);
    const effCertStartDate = certification_start_date || cert.certification_start_date;
    const effCurrentCycleDate = current_cycle_start_date || cert.current_cycle_start_date;
    const effOriginalCycleDate = original_cycle_start_date || cert.original_cycle_start_date;
    const effProductsCovered = (products_covered && Array.isArray(products_covered)) ? products_covered : cert.products_covered;
    const effProductDetails = (product_details && Array.isArray(product_details)) ? product_details : cert.product_details;
    const effTableColsInput = req.body.product_table_columns !== undefined ? Number(req.body.product_table_columns) : cert.product_table_columns;

    if (!isPreviewOnly) {
      if (certificate_number) cert.certificate_number = certificate_number;
      if (certificate_type) cert.certificate_type = certificate_type;
      if (company_name) cert.company_name = company_name;
      if (company_address !== undefined) cert.company_address = company_address;
      if (manufacturing_address !== undefined) cert.manufacturing_address = (manufacturing_address || '').trim();
      if (product_category) {
        cert.product_category = product_category;
        cert.scope = product_category;
      } else if (scope) {
        cert.scope = scope;
      }
      if (issue_date) cert.issue_date = issue_date;
      if (expiry_date) cert.expiry_date = expiry_date;
      if (audit_date !== undefined) cert.audit_date = audit_date;
      else if (certification_start_date) cert.audit_date = certification_start_date;
      if (certification_start_date) cert.certification_start_date = certification_start_date;
      if (current_cycle_start_date) cert.current_cycle_start_date = current_cycle_start_date;
      if (original_cycle_start_date) cert.original_cycle_start_date = original_cycle_start_date;

      if (products_covered && Array.isArray(products_covered)) {
        cert.products_covered = products_covered;
      }
      if (product_details && Array.isArray(product_details)) {
        cert.product_details = product_details;
      }
      if (req.body.product_table_columns !== undefined) {
        cert.product_table_columns = Number(req.body.product_table_columns);
      }

      // If this certificate has an admin-uploaded custom PDF and force is not explicitly requested, PRESERVE IT!
      if (cert.is_custom_upload && cert.certificate_url && !req.body.force && !req.body.force_regenerate) {
        console.log(`[Certificate] Preserving admin-uploaded certificate PDF for ${cert.certificate_number} during regenerate call.`);
        cert.updated_at = new Date();
        await cert.save();
        return res.json({
          success: true,
          message: 'Admin-uploaded certificate preserved. System did not overwrite your file.',
          certificateUrl: cert.certificate_url,
          data: cert,
          is_custom_upload: true
        });
      }

      // If forced to regenerate from template, clear custom upload flag
      if (req.body.force || req.body.force_regenerate) {
        cert.is_custom_upload = false;
        cert.uploaded_filename = null;
      }
    }

    const hasExplicitDetails = Array.isArray(product_details);
    const prods = hasExplicitDetails
      ? effProductDetails
      : (effProductDetails && effProductDetails.length > 0)
        ? effProductDetails
        : (effProductsCovered || []).map((p) => ({
          code: typeof p === 'object' && p.code ? p.code : '',
          name: typeof p === 'string' ? p : (p.name || p.title || p.description),
          description: typeof p === 'object' ? (p.description || p.name) : p
        }));

    const filename = `${effCertNumber}.pdf`;
    const s3Key = generateS3Key(isPreviewOnly ? 'certificates/previews' : 'certificates', filename);
    const certPath = getS3PathFromKey(s3Key);
    const fullCertUrl = resolveCertificateUrl(certPath);

    // Derive the normalised scheme to get its defaultColumns
    const regenNormScheme = normalizeCertificateType(effCertType || 'HFA Scheme', effScope || '');
    const regenSchemeDef = CERTIFICATE_SCHEMES[regenNormScheme] || CERTIFICATE_SCHEMES['HFA SCHEME NON MEAT'];
    // Respect any explicitly stored column count; otherwise use the scheme default (HFA=1, GSO/SMIIC=2)
    const regenTableCols = [1, 2, 3].includes(Number(effTableColsInput))
      ? Number(effTableColsInput)
      : regenSchemeDef.defaultColumns;

    const pdfBuffer = await generateCertificate({
      certificateType: effCertType || 'HFA Scheme',
      businessName: effCompanyName || '',
      businessAddress: effCompanyAddress || '',
      manufacturerAddress: effMfgAddress || '',
      certificateNumber: effCertNumber,
      scopeOfCertification: effScope || '',
      productCategory: effScope,
      productCategories: prods,
      products: prods,
      productTableColumns: regenTableCols,
      issueDate: effIssueDate || new Date(),
      expiryDate: effExpiryDate || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      auditDate: effAuditDate || effCertStartDate || effIssueDate || new Date(),
      certificationStartDate: effCertStartDate || effIssueDate || new Date(),
      currentCycleStartDate: effCurrentCycleDate || effIssueDate || new Date(),
      originalCycleStartDate: effOriginalCycleDate || effIssueDate || new Date(),
      certificate_url: fullCertUrl
    });

    const newUrl = await uploadToS3(pdfBuffer, filename, 'application/pdf', isPreviewOnly ? 'certificates/previews' : 'certificates', s3Key);

    if (isPreviewOnly) {
      return res.json({
        success: true,
        previewOnly: true,
        message: 'Certificate preview regenerated (not saved to database yet)',
        certificateUrl: newUrl
      });
    }

    cert.certificate_url = newUrl;
    cert.updated_at = new Date();
    await cert.save();

    res.json({
      success: true,
      message: 'Certificate PDF regenerated successfully',
      certificateUrl: newUrl,
      data: cert
    });
  } catch (err) {
    console.error('Regenerate PDF error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Handler: Finalize review, set active, update application, and send to client
// Supported endpoints: PUT/POST /api/certificates/:id/approve & PUT/POST /api/certificates/:id/approve-and-send
// Requires: Review Certificate Privilege (can_review_certificate) OR Superadmin
const handleApproveAndSendCertificate = async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const {
      company_name,
      company_address,
      manufacturing_address,
      scope,
      product_category,
      issue_date,
      expiry_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      products_covered,
      product_details,
      certificate_type,
      certificate_number,
      review_notes
    } = req.body || {};

    // Apply any final review edits if provided
    if (certificate_number) cert.certificate_number = certificate_number;
    if (certificate_type) cert.certificate_type = certificate_type;
    if (company_name) cert.company_name = company_name;
    if (company_address) cert.company_address = company_address;
    if (manufacturing_address) cert.manufacturing_address = manufacturing_address;
    if (product_category) {
      cert.product_category = product_category;
      cert.scope = product_category;
    } else if (scope) {
      cert.scope = scope;
    }
    if (issue_date) cert.issue_date = issue_date;
    if (expiry_date) cert.expiry_date = expiry_date;
    if (certification_start_date) cert.certification_start_date = certification_start_date;
    if (current_cycle_start_date) cert.current_cycle_start_date = current_cycle_start_date;
    if (original_cycle_start_date) cert.original_cycle_start_date = original_cycle_start_date;
    if (review_notes !== undefined) cert.review_notes = review_notes;
    if (req.body?.product_table_columns !== undefined) {
      cert.product_table_columns = Number(req.body.product_table_columns);
    }

    if (products_covered) {
      if (Array.isArray(products_covered)) {
        cert.products_covered = products_covered;
      } else if (typeof products_covered === 'string') {
        try {
          const parsed = JSON.parse(products_covered);
          cert.products_covered = Array.isArray(parsed) ? parsed : products_covered.split(',').map(p => p.trim()).filter(Boolean);
        } catch (e) {
          cert.products_covered = products_covered.split(',').map(p => p.trim()).filter(Boolean);
        }
      }
    }

    if (product_details) {
      if (Array.isArray(product_details)) {
        cert.product_details = product_details;
      } else if (typeof product_details === 'string') {
        try {
          cert.product_details = JSON.parse(product_details);
        } catch (e) { }
      }
    }

    // Determine PDF source: Admin uploaded file VS Preserved upload VS Template generation
    if (req.file) {
      const uploadedUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'certificates');
      cert.certificate_url = uploadedUrl;
      cert.is_custom_upload = true;
      cert.uploaded_filename = req.file.originalname;
      console.log(`[Certificate] Admin uploaded replacement certificate PDF on approval for ${cert.certificate_number}`);
    } else if (cert.is_custom_upload && cert.certificate_url) {
      // PRESERVE ADMIN UPLOADED CERTIFICATE EXACTLY AS UPLOADED — DO NOT OVERWRITE
      console.log(`[Certificate] Preserving admin-uploaded certificate PDF for ${cert.certificate_number} on approval & send.`);
    } else {
      // Regenerate final PDF to ensure it is 100% up-to-date with reviewer edits
      try {
        const prods = (cert.product_details && cert.product_details.length > 0)
          ? cert.product_details
          : (cert.products_covered || []).map((p) => ({
            code: typeof p === 'object' && p.code ? p.code : '',
            name: typeof p === 'string' ? p : (p.name || p.title || p.description),
            description: typeof p === 'object' ? (p.description || p.name) : p
          }));

        const filename = `${cert.certificate_number}.pdf`;
        const s3Key = generateS3Key('certificates', filename);
        const certPath = getS3PathFromKey(s3Key);
        const fullCertUrl = resolveCertificateUrl(certPath);

        // Derive the normalised scheme to get its defaultColumns
        const approveNormScheme = normalizeCertificateType(cert.certificate_type || 'HFA Scheme', cert.scope || cert.product_category || '');
        const approveSchemeDef = CERTIFICATE_SCHEMES[approveNormScheme] || CERTIFICATE_SCHEMES['HFA SCHEME NON MEAT'];
        // Respect any explicitly stored column count; otherwise use the scheme default (HFA=1, GSO/SMIIC=2)
        const approveTableCols = [1, 2, 3].includes(Number(cert.product_table_columns))
          ? Number(cert.product_table_columns)
          : approveSchemeDef.defaultColumns;

        const pdfBuffer = await generateCertificate({
          certificateType: cert.certificate_type || 'HFA Scheme',
          businessName: cert.company_name || '',
          businessAddress: cert.company_address || '',
          manufacturerAddress: cert.manufacturing_address || '',
          certificateNumber: cert.certificate_number,
          scopeOfCertification: cert.scope || '',
          productCategory: cert.scope,
          productCategories: prods,
          products: prods,
          productTableColumns: approveTableCols,
          issueDate: cert.issue_date || new Date(),
          expiryDate: cert.expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
          certificationStartDate: cert.certification_start_date || cert.issue_date || new Date(),
          currentCycleStartDate: cert.current_cycle_start_date || cert.issue_date || new Date(),
          originalCycleStartDate: cert.original_cycle_start_date || cert.issue_date || new Date(),
          certificate_url: fullCertUrl
        });
        cert.certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);
      } catch (genErr) {
        console.warn('PDF re-render during approve-and-send warning:', genErr.message);
      }
    }

    cert.status = 'active';
    cert.reviewed_by = req.user._id;
    cert.reviewed_at = new Date();
    cert.updated_at = new Date();

    const savedCert = await cert.save();

    // Execute issuance actions (application status update, email, client notification, superseding)
    await performCertificateIssuance({
      certificate: savedCert,
      application_id: savedCert.application_id,
      client_id: savedCert.client_id,
      site_id: savedCert.site_id,
      certNo: savedCert.certificate_number,
      user: req.user
    });

    res.json({
      success: true,
      message: 'Certificate approved and issued to client successfully!',
      data: savedCert
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Aliases for approve endpoints to ensure compatibility across all admin pages
router.post('/:id/approve-and-send', authenticateToken, requireReviewCertificatePrivilege, upload.single('certificate_file'), handleApproveAndSendCertificate);
router.put('/:id/approve-and-send', authenticateToken, requireReviewCertificatePrivilege, upload.single('certificate_file'), handleApproveAndSendCertificate);
router.put('/:id/approve', authenticateToken, requireReviewCertificatePrivilege, upload.single('certificate_file'), handleApproveAndSendCertificate);
router.post('/:id/approve', authenticateToken, requireReviewCertificatePrivilege, upload.single('certificate_file'), handleApproveAndSendCertificate);

// Helper function to build cert data from Application
async function buildCertDataFromApplication(application) {
  const User = (await import('../models/User.js')).default;
  const client = await User.findById(application.client_id);
  const companyForId = client ? (client.company_name || client.full_name) : application.establishment_name;
  const isAddOn = Boolean(
    application?.is_add_on ||
    application?.application_type === 'addon' ||
    application?.application_type === 'add-on' ||
    application?.application_type === 'add_on' ||
    application?.application_number?.includes('-AD-') ||
    application?.application_number?.startsWith('ADD-')
  );
  const isRenApp = (
    String(application?.application_type || '').toLowerCase().includes('renewal') ||
    String(application?.type || '').toLowerCase().includes('renewal') ||
    Boolean(application?.is_renewal) ||
    Boolean(application?.renewed_certificate_id) ||
    String(application?.application_number || '').includes('-RE-') ||
    String(application?.category || '').toLowerCase().includes('renewal')
  );
  const isSurvApp = (
    String(application?.application_type || '').toLowerCase().includes('surveillance') ||
    String(application?.type || '').toLowerCase().includes('surveillance') ||
    Boolean(application?.is_surveillance) ||
    String(application?.application_number || '').includes('-SU-') ||
    String(application?.category || '').toLowerCase().includes('surveillance')
  );
  const certTypeCode = isAddOn ? 'AD' : (isRenApp ? 'RE' : (isSurvApp ? 'SU' : 'NE'));
  const certNumber = generateHfaId(companyForId, certTypeCode);

  let scheme = 'HFA Scheme (meat)';
  if (isSurvApp) scheme = 'SURVEILLANCE LETTER';
  else if (application?.category?.toLowerCase().includes('cosmetic')) scheme = 'Cosmetics';
  else if (application?.category?.toLowerCase().includes('meat') && !application?.category?.toLowerCase().includes('non')) scheme = 'HFA Scheme (meat)';
  else if (application?.category?.toLowerCase().includes('gso') || application?.category?.toLowerCase().includes('uae')) scheme = 'GSO non-meat';
  else if (application?.category?.toLowerCase().includes('non-meat') || application?.category?.toLowerCase().includes('non meat')) scheme = 'HFA Scheme (non-meat)';

  const productCategories = (application.products || []).map((p) => ({
    code: p.brand || p.code || '',
    name: p.name,
    description: p.description || p.name
  }));

  const issueDate = new Date();
  const expiryDate = (scheme === 'GSO meat' || scheme === 'GSO non-meat')
    ? new Date(Date.now() + 3 * 365 * 24 * 60 * 60 * 1000)
    : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

    const filename = `${certNumber}.pdf`;
    const s3Key = generateS3Key('certificates', filename);
    const certPath = getS3PathFromKey(s3Key);
    const fullCertUrl = resolveCertificateUrl(certPath);

    return {
      certificateType: scheme,
      businessName: client ? (client.company_name || client.full_name || '') : (application.establishment_name || ''),
      businessAddress: application.establishment_address || '',
      manufacturerAddress: application.manufacturer_address || '',
      certificateNumber: certNumber,
      scopeOfCertification: application.scope || '',
      productCategories,
      products: productCategories,
      issueDate,
      expiryDate,
      certificationStartDate: issueDate,
      currentCycleStartDate: issueDate,
      originalCycleStartDate: issueDate,
      certificate_url: fullCertUrl,
      s3Key
    };
  }

// POST /api/certificates/generate
router.post('/generate', authenticateToken, requireCertificateOfficer, requireFinalInvoicePaidForCertificate, async (req, res) => {
  try {
    const { applicationId } = req.body;
    if (!applicationId) {
      return res.status(400).json({ error: 'applicationId is required' });
    }

    const application = await Application.findById(applicationId);
    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    // Check if an active or pending review certificate already exists for this application
    let existingCert = await Certificate.findOne({ application_id: applicationId, status: { $in: ['active', 'under_review'] } });
    if (existingCert) {
      return res.status(400).json({
        error: existingCert.status === 'under_review'
          ? 'A certificate draft for this application is already in Pending Review. Please inspect and approve it on the review page.'
          : 'An active certificate already exists for this application. Use the regenerate endpoint to recreate it.',
        certificateNumber: existingCert.certificate_number,
        certificateUrl: existingCert.certificate_url,
        reviewUrl: `/certificates/${existingCert._id}/review`
      });
    }

    const certData = await buildCertDataFromApplication(application);
    const pdfBuffer = await generateCertificate(certData);

    // Upload to S3
    const filename = `${certData.certificateNumber}.pdf`;
    const certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', certData.s3Key);

    // Save certificate record strictly in under_review (Pending Review)
    const certificate = new Certificate({
      certificate_number: certData.certificateNumber,
      client_id: application.client_id.toString(),
      application_id: application._id,
      site_id: application.site_id,
      certificate_type: application.application_type || 'Halal Certificate',
      issue_date: certData.issueDate,
      products_covered: (certData.productCategories || []).map(p => typeof p === 'string' ? p : (p?.name || '')).filter(Boolean),
      certificate_url,
      status: 'under_review'
    });

    const data = await certificate.save();

    // Ensure application status is set to ready_for_certificate awaiting QA review
    await Application.findByIdAndUpdate(applicationId, {
      status: 'ready_for_certificate',
      updated_at: new Date()
    });

    res.status(201).json({
      success: true,
      message: 'Certificate created and sent to Pending Review for QA inspection.',
      certificateUrl: certificate_url,
      certificateNumber: certData.certificateNumber,
      reviewUrl: `/certificates/${data._id}/review`,
      data
    });
  } catch (err) {
    console.error('Certificate generation endpoint failed:', err);
    res.status(500).json({ error: 'Certificate generation failed: ' + err.message });
  }
});

// POST /api/certificates/:certificateId/regenerate
router.post('/:certificateId/regenerate', authenticateToken, requireReviewCertificatePrivilege, async (req, res) => {
  try {
    const certificate = await Certificate.findById(req.params.certificateId);
    if (!certificate) {
      return res.status(404).json({ error: 'Certificate not found' });
    }

    const application = await Application.findById(certificate.application_id);
    const client = await User.findById(certificate.client_id || application?.client_id);

    // Allow body overrides if passed during review
    const {
      company_name,
      company_address,
      manufacturing_address,
      scope,
      issue_date,
      expiry_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      certificate_type,
      products_covered,
      product_details
    } = req.body || {};

    if (certificate_type) certificate.certificate_type = certificate_type;
    if (company_name) certificate.company_name = company_name;
    if (company_address) certificate.company_address = company_address;
    if (manufacturing_address) certificate.manufacturing_address = manufacturing_address;
    if (scope) certificate.scope = scope;
    if (issue_date) certificate.issue_date = issue_date;
    if (expiry_date) certificate.expiry_date = expiry_date;
    if (certification_start_date) certificate.certification_start_date = certification_start_date;
    if (current_cycle_start_date) certificate.current_cycle_start_date = current_cycle_start_date;
    if (original_cycle_start_date) certificate.original_cycle_start_date = original_cycle_start_date;
    if (req.body.product_table_columns) certificate.product_table_columns = Number(req.body.product_table_columns);

    // If this certificate has an admin-uploaded custom PDF and force is not explicitly requested, PRESERVE IT!
    if (certificate.is_custom_upload && certificate.certificate_url && !req.body.force && !req.body.force_regenerate) {
      console.log(`[Certificate] Preserving admin-uploaded certificate PDF for ${certificate.certificate_number} during regenerate call.`);
      certificate.updated_at = new Date();
      await certificate.save();
      return res.json({
        success: true,
        message: 'Admin-uploaded certificate preserved. System did not overwrite your file.',
        certificateUrl: certificate.certificate_url,
        data: certificate,
        is_custom_upload: true
      });
    }

    if (req.body.force || req.body.force_regenerate) {
      certificate.is_custom_upload = false;
      certificate.uploaded_filename = null;
    }

    let parsedProducts = certificate.products_covered || [];
    if (products_covered) {
      if (Array.isArray(products_covered)) {
        parsedProducts = products_covered;
        certificate.products_covered = products_covered;
      } else if (typeof products_covered === 'string') {
        try {
          parsedProducts = JSON.parse(products_covered);
          certificate.products_covered = parsedProducts;
        } catch (e) {
          parsedProducts = products_covered.split(',').map(p => p.trim()).filter(Boolean);
          certificate.products_covered = parsedProducts;
        }
      }
    }

    if (product_details) {
      if (Array.isArray(product_details)) {
        certificate.product_details = product_details;
      } else if (typeof product_details === 'string') {
        try {
          certificate.product_details = JSON.parse(product_details);
        } catch (e) { }
      }
    }

    const resolvedBusinessName = (certificate.company_name !== undefined && certificate.company_name !== null ? certificate.company_name : (client?.company_name || client?.full_name || application?.establishment_name || '')).trim();
    const resolvedBusinessAddress = (certificate.company_address !== undefined && certificate.company_address !== null ? certificate.company_address : (application?.establishment_address || client?.address || '')).trim();
    const resolvedManufacturerAddress = (certificate.manufacturing_address !== undefined && certificate.manufacturing_address !== null ? certificate.manufacturing_address : (application?.manufacturer_address || '')).trim();
    const resolvedScope = (certificate.scope !== undefined && certificate.scope !== null ? certificate.scope : (application?.scope || '')).trim();

    const prods = (certificate.product_details && certificate.product_details.length > 0)
      ? certificate.product_details
      : (Array.isArray(parsedProducts) && parsedProducts.length > 0 ? parsedProducts : ['Certified Halal Products'])
        .map((p) => ({
          code: typeof p === 'object' && p.code ? p.code : '',
          name: typeof p === 'string' ? p : (p?.name || p?.title || p?.description || String(p)),
          description: typeof p === 'object' ? (p?.description || p?.name) : p
        }));

    const filename = `${certificate.certificate_number}.pdf`;
    const s3Key = generateS3Key('certificates', filename);
    const certPath = getS3PathFromKey(s3Key);
    const fullCertUrl = resolveCertificateUrl(certPath);

    const certData = {
      certificateType: certificate.certificate_type || 'HFA Scheme',
      businessName: resolvedBusinessName,
      businessAddress: resolvedBusinessAddress,
      manufacturerAddress: resolvedManufacturerAddress,
      certificateNumber: certificate.certificate_number,
      scopeOfCertification: resolvedScope,
      productCategories: prods,
      products: prods,
      productTableColumns: certificate.product_table_columns || 2,
      issueDate: certificate.issue_date || new Date(),
      expiryDate: certificate.expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      certificationStartDate: certificate.certification_start_date || certificate.issue_date || new Date(),
      currentCycleStartDate: certificate.current_cycle_start_date || certificate.issue_date || new Date(),
      originalCycleStartDate: certificate.original_cycle_start_date || certificate.issue_date || new Date(),
      certificate_url: fullCertUrl
    };

    const pdfBuffer = await generateCertificate(certData);

    // Upload to S3
    const certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);

    // Update certificate URL
    certificate.certificate_url = certificate_url;
    certificate.updated_at = new Date();
    await certificate.save();

    res.json({
      success: true,
      certificateUrl: certificate_url,
      certificateNumber: certificate.certificate_number,
      data: certificate
    });
  } catch (err) {
    console.error('Certificate regeneration endpoint failed:', err);
    res.status(500).json({ error: 'Certificate regeneration failed: ' + err.message });
  }
});

// GET /api/certificates/:id/download
router.get('/:id/download', authenticateToken, async (req, res) => {
  try {
    const certificate = await Certificate.findById(req.params.id);
    if (!certificate) return res.status(404).json({ error: 'Certificate not found' });

    // Client can only download their own certificate; all admin tokens are authorized
    const allowedClientIds = [
      req.user._id?.toString(),
      req.user.id?.toString(),
      req.user.parent_client_id?.toString(),
      req.user.company_id?.toString()
    ].filter(Boolean);
    const isClientMatch = allowedClientIds.includes(certificate.client_id?.toString()) ||
      (req.user.company_name && certificate.company_name && req.user.company_name.trim().toLowerCase() === certificate.company_name.trim().toLowerCase());
    if (!isAdminUser(req.user, req) && !isClientMatch) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!certificate.certificate_url) {
      try {
        const productsList = Array.isArray(certificate.product_details) && certificate.product_details.length > 0
          ? certificate.product_details.map(p => ({ code: p.code || '', name: p.name || '' }))
          : (Array.isArray(certificate.products_covered) ? certificate.products_covered.map(p => ({ code: '', name: p })) : []);

        const filename = `${certificate.certificate_number.replace(/[\/\\:]/g, '_')}.pdf`;
        const s3Key = generateS3Key('certificates', filename);
        const certPath = getS3PathFromKey(s3Key);
        const fullCertUrl = resolveCertificateUrl(certPath);

        // Resolve the scheme so we can pick the correct column default
        const dlNormScheme = normalizeCertificateType(
          certificate.certificate_type || 'HFA Scheme',
          certificate.scope || certificate.product_category || ''
        );
        const dlSchemeDef = CERTIFICATE_SCHEMES[dlNormScheme] || CERTIFICATE_SCHEMES['HFA SCHEME NON MEAT'];
        const dlTableCols = [1, 2, 3].includes(Number(certificate.product_table_columns))
          ? Number(certificate.product_table_columns)
          : dlSchemeDef.defaultColumns;

        const pdfBuffer = await generateCertificate({
          certificateType: certificate.certificate_type || 'HFA Scheme',
          businessName: certificate.company_name || '',
          businessAddress: certificate.company_address || '',
          manufacturerAddress: certificate.manufacturing_address || '',
          certificateNumber: certificate.certificate_number,
          scopeOfCertification: certificate.scope || '',
          productCategory: certificate.product_category || certificate.scope || '',
          productCategories: productsList,
          products: productsList,
          productTableColumns: dlTableCols,
          issueDate: certificate.issue_date || new Date(),
          expiryDate: certificate.expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
          certificationStartDate: certificate.certification_start_date || certificate.issue_date || new Date(),
          currentCycleStartDate: certificate.current_cycle_start_date || certificate.issue_date || new Date(),
          originalCycleStartDate: certificate.original_cycle_start_date || certificate.issue_date || new Date(),
          certificate_url: fullCertUrl
        });

        const uploadedUrl = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);
        certificate.certificate_url = uploadedUrl;
        await certificate.save();
      } catch (genErr) {
        console.error('On-demand PDF generation error:', genErr.message);
        return res.status(404).json({ error: 'Certificate file URL is not available and generation failed.' });
      }
    }

    // Redirect to the correct file endpoint — handles S3, legacy GridFS, and absolute URLs
    const host = process.env.API_URL || `${req.protocol}://${req.get('host')}`;
    let certUrl = certificate.certificate_url;
    const isDownload = req.query.download === 'true' || req.query.download === '1';

    if (isDownload && !certUrl.includes('download=')) {
      const sep = certUrl.includes('?') ? '&' : '?';
      certUrl = `${certUrl}${sep}download=1`;
    }

    if (certUrl.startsWith('http://') || certUrl.startsWith('https://')) {
      // Absolute URL (e.g. direct S3 or CDN link) — redirect directly
      res.redirect(certUrl);
    } else if (certUrl.startsWith('/api/files/s3/')) {
      // New S3-backed route — stream via the S3 file handler
      res.redirect(`${host}${certUrl}`);
    } else if (certUrl.startsWith('/api/files/')) {
      // Legacy GridFS path — serve via GridFS streaming handler
      res.redirect(`${host}${certUrl}`);
    } else if (certUrl.startsWith('/')) {
      res.redirect(`${host}${certUrl}`);
    } else {
      res.redirect(certUrl);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/certificates/direct-issue (Superadmin & Authorized Staff: direct certificate and product issuance without application)
router.post('/direct-issue', authenticateToken, requireDirectCertificatePermission, upload.single('certificate_file'), async (req, res) => {
  try {
    const {
      client_id,
      new_client_name,
      new_client_company,
      company_name_override,
      product_category,
      new_client_email,
      new_client_phone,
      new_client_address,
      new_client_postcode,
      new_client_country,

      site_id,
      site_name,
      site_address,
      manufacturer_address,

      certificate_number,
      certificate_type,
      scope_of_certification,
      issue_date,
      expiry_date,
      certification_start_date,
      current_cycle_start_date,
      original_cycle_start_date,
      status,
      notes,

      products,

      auto_generate_pdf,
      send_email,
      send_notification
    } = req.body;

    let targetClientId = client_id;
    let targetClient = null;

    // 1. Resolve or create client
    if (!targetClientId && new_client_email) {
      let existingUser = await User.findOne({ email: new_client_email.toLowerCase().trim() });
      if (existingUser) {
        targetClientId = existingUser._id.toString();
        targetClient = existingUser;
      } else {
        const randomPassword = Math.random().toString(36).slice(-10) + '!A1';
        const newUser = new User({
          email: new_client_email.toLowerCase().trim(),
          password: randomPassword,
          full_name: new_client_name || new_client_company,
          company_name: new_client_company || new_client_name,
          phone: new_client_phone || '',
          address: new_client_address || '',
          postcode: new_client_postcode || '',
          country: new_client_country || 'United Kingdom',
          role: 'client',
          is_verified: true,
          is_active: true
        });
        targetClient = await newUser.save();
        targetClientId = targetClient._id.toString();
      }
    } else if (targetClientId) {
      targetClient = await User.findById(targetClientId);
      if (!targetClient) {
        return res.status(404).json({ error: 'Client account not found.' });
      }
    } else {
      return res.status(400).json({ error: 'Client ID or new client details are required.' });
    }

    // 2. Resolve or create Site if needed
    let targetSiteId = site_id || null;
    let businessAddress = (site_address || '').trim();

    if (!businessAddress && targetSiteId) {
      const existingSite = await Site.findById(targetSiteId);
      if (existingSite) {
        const parts = [existingSite.address_1, existingSite.address_2, existingSite.city, existingSite.state, existingSite.postcode, existingSite.country].map(p => (p || '').trim()).filter(Boolean);
        businessAddress = parts.join(', ') || existingSite.address_1 || '';
      }
    }

    if (!businessAddress && targetClientId) {
      // Check client user address
      const userParts = [targetClient.address, targetClient.postcode, targetClient.country].map(p => (p || '').trim()).filter(Boolean);
      if (userParts.length > 0) {
        businessAddress = userParts.join(', ');
      } else {
        // Fallback: Check if client has a registered site in Site collection
        const clientFirstSite = await Site.findOne({ client_id: targetClientId });
        if (clientFirstSite) {
          const parts = [clientFirstSite.address_1, clientFirstSite.address_2, clientFirstSite.city, clientFirstSite.state, clientFirstSite.postcode, clientFirstSite.country].map(p => (p || '').trim()).filter(Boolean);
          businessAddress = parts.join(', ') || clientFirstSite.address_1 || '';
          if (!targetSiteId) targetSiteId = clientFirstSite._id;
        }
      }
    }

    if (!businessAddress) {
      businessAddress = '';
    }

    let manufacturerAddr = (manufacturer_address || '').trim();

    if (!targetSiteId && site_name && site_address) {
      const newSite = new Site({
        client_id: targetClientId,
        name: site_name,
        email: targetClient.email,
        address_1: site_address,
        postcode: new_client_postcode || targetClient.postcode || 'N/A',
        state: 'N/A',
        country: new_client_country || targetClient.country || 'United Kingdom',
        contact_name: targetClient.full_name || targetClient.company_name,
        contact_phone_number: targetClient.phone || '0000000000'
      });
      const savedSite = await newSite.save();
      targetSiteId = savedSite._id;
    }

    if (!targetSiteId) {
      return res.status(400).json({ error: 'Site selection is compulsory. A certificate must be issued for a specific site.' });
    }

    // 3. Resolve Certificate Number
    const companyForId = targetClient?.company_name || targetClient?.full_name || new_client_company || 'HFA';
    const isAddOn = Boolean(
      req.body.is_add_on === true || req.body.is_add_on === 'true' ||
      (certificate_type && (certificate_type.toLowerCase().includes('add') || certificate_type.toLowerCase().includes('addon')))
    );
    const certTypeCode = (certificate_type && certificate_type.toLowerCase().includes('surv'))
      ? 'SU'
      : (isAddOn
        ? 'AD'
        : ((certificate_type && certificate_type.toLowerCase().includes('renew'))
          ? 'RE'
          : ((certificate_type && certificate_type.toLowerCase().includes('ext')) ? 'EX' : 'NE')));
    let certNumber = (certificate_number && certificate_number.trim())
      ? certificate_number.trim()
      : generateHfaId(companyForId, certTypeCode);
    if (isAddOn && certNumber && certNumber.includes('-NE-')) {
      certNumber = certNumber.replace('-NE-', '-AD-');
    }

    const existingCertWithNo = await Certificate.findOne({ certificate_number: certNumber });
    if (existingCertWithNo) {
      return res.status(400).json({ error: `Certificate number "${certNumber}" is already in use. Please choose a different number.` });
    }

    // 4. Parse Products
    let parsedProducts = [];
    if (typeof products === 'string') {
      try {
        parsedProducts = JSON.parse(products);
      } catch {
        parsedProducts = products.split(',').map(p => ({ name: p.trim() })).filter(p => p.name);
      }
    } else if (Array.isArray(products)) {
      parsedProducts = products;
    }

    const cleanProducts = [];
    for (const p of parsedProducts) {
      const name = typeof p === 'string' ? p.trim() : (p.name || '').trim();
      if (!name) continue;

      cleanProducts.push({
        _sourceId: typeof p === 'object' ? (p._sourceId || p._id || p.id || null) : null,
        name,
        code: typeof p === 'object' ? (p.code || p.barcode || '') : '',
        category: typeof p === 'object' ? (p.category || 'General Food') : 'General Food',
        product_type: typeof p === 'object' ? (p.product_type || 'Processed') : 'Processed',
        barcode: typeof p === 'object' ? (p.barcode || '') : '',
        description: typeof p === 'object' ? (p.description || '') : '',
        ingredients: typeof p === 'object' ? (Array.isArray(p.ingredients) ? p.ingredients : (p.ingredients ? [p.ingredients] : [])) : []
      });
    }

    const productsCoveredNames = cleanProducts.map(p => p.name);

    // 5. Handle Certificate File / Generation
    const parsedIssueDate = issue_date ? new Date(issue_date) : new Date();
    const parsedExpiryDate = expiry_date ? new Date(expiry_date) : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const parsedCertStartDate = certification_start_date ? new Date(certification_start_date) : parsedIssueDate;
    const parsedCurrentCycle = current_cycle_start_date ? new Date(current_cycle_start_date) : parsedIssueDate;
    const parsedOrigCycle = original_cycle_start_date ? new Date(original_cycle_start_date) : parsedIssueDate;

    const effectiveBusinessName = company_name_override || targetClient.company_name || targetClient.full_name || 'Valued Client';
    const effectiveScope = product_category || scope_of_certification || 'Halal Food Certification';
    const rawTableCols = parseInt(req.body.product_table_columns || req.body.table_layout || req.body.productTableColumns || req.body.tableLayout, 10);
    const resolvedTableCols = (rawTableCols >= 1 && rawTableCols <= 3) ? rawTableCols : 2;

    let certificate_url = null;
    let is_custom_upload = false;
    let uploaded_filename = null;
    if (req.file) {
      certificate_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'certificates');
      is_custom_upload = true;
      uploaded_filename = req.file.originalname;
    } else if (auto_generate_pdf === 'true' || auto_generate_pdf === true || !req.file) {
      const filename = `${certNumber}.pdf`;
      const s3Key = generateS3Key('certificates', filename);
      const certPath = getS3PathFromKey(s3Key);
      const fullCertUrl = resolveCertificateUrl(certPath);

      const certData = {
        certificateType: certificate_type || 'GSO MEAT',
        businessName: effectiveBusinessName,
        businessAddress: businessAddress,
          manufacturerAddress: manufacturerAddr,
          certificateNumber: certNumber,
          scopeOfCertification: effectiveScope,
          productCategory: effectiveScope,
          productCategories: cleanProducts.length > 0
            ? cleanProducts.map(p => ({ code: p.code || '', name: p.name, description: p.description || p.name, category: p.category || 'Halal Certified' }))
            : [],
          products: cleanProducts.length > 0
            ? cleanProducts.map(p => ({ code: p.code || '', name: p.name, description: p.description || p.name, category: p.category || 'Halal Certified' }))
            : [],
          productTableColumns: resolvedTableCols,
          issueDate: parsedIssueDate,
          expiryDate: parsedExpiryDate,
          auditDate: req.body.audit_date || parsedCertStartDate || parsedIssueDate,
          certificationStartDate: parsedCertStartDate,
          currentCycleStartDate: parsedCurrentCycle,
          originalCycleStartDate: parsedOrigCycle,
          certificate_url: fullCertUrl
        };

        try {
          const pdfBuffer = await generateCertificate(certData);
          certificate_url = await uploadToS3(pdfBuffer, filename, 'application/pdf', 'certificates', s3Key);
        } catch (pdfErr) {
          console.warn('Auto PDF generation warning:', pdfErr.message);
        }
    }

    // 6. Save Certificate
    const certificate = new Certificate({
      certificate_number: certNumber,
      client_id: targetClientId,
      site_id: targetSiteId || undefined,
      certificate_type: certificate_type || 'GSO MEAT',
      company_name: effectiveBusinessName,
      company_address: businessAddress,
      manufacturing_address: manufacturerAddr,
      scope: effectiveScope,
      issue_date: parsedIssueDate,
      expiry_date: parsedExpiryDate,
      audit_date: req.body.audit_date || parsedCertStartDate || parsedIssueDate,
      certification_start_date: parsedCertStartDate,
      current_cycle_start_date: parsedCurrentCycle,
      original_cycle_start_date: parsedOrigCycle,
      products_covered: productsCoveredNames,
      product_details: cleanProducts,
      product_table_columns: resolvedTableCols,
      certificate_url,
      is_custom_upload,
      uploaded_filename,
      status: status || 'active',
      is_direct_issuance: true,
      is_add_on: isAddOn,
      issued_by: req.user._id,
      notes: notes || 'Directly issued by Superadmin'
    });

    const savedCert = await certificate.save();

    // Auto-promote company lifecycle category to 'certified' when an active certificate is issued directly
    if (savedCert.status === 'active' && targetClientId && mongoose.Types.ObjectId.isValid(String(targetClientId))) {
      await User.updateOne(
        { _id: targetClientId },
        { $set: { company_category: 'certified' } }
      ).catch(() => {});
    }

    // Mark previous active certificates for this site / client as superseded / inactive
    const prevSiteFilter = [];
    if (targetSiteId) {
      prevSiteFilter.push({ site_id: targetSiteId });
      if (mongoose.Types.ObjectId.isValid(targetSiteId)) {
        prevSiteFilter.push({ site_id: new mongoose.Types.ObjectId(targetSiteId) });
      }
    }
    if (savedCert.site_name && savedCert.site_name.trim()) {
      prevSiteFilter.push({ site_name: savedCert.site_name.trim() });
    }
    if (prevSiteFilter.length === 0 && targetClientId) {
      prevSiteFilter.push({ client_id: targetClientId.toString() });
    }

    if (prevSiteFilter.length > 0) {
      await Certificate.updateMany(
        {
          _id: { $ne: savedCert._id },
          $or: prevSiteFilter,
          status: { $in: ['active', 'draft', 'under_review'] }
        },
        {
          $set: {
            status: 'inactive',
            is_renewed: true,
            superseded_by: savedCert._id,
            updated_at: new Date()
          }
        }
      );
    }

    // 7. Save / Link Products in Product collection linked to certificate
    const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const createdProductDocs = [];
    for (const prod of cleanProducts) {
      let existingProd = null;
      const prodId = prod._sourceId;
      if (prodId && mongoose.isValidObjectId(prodId)) {
        existingProd = await Product.findOne({ _id: prodId, client_id: targetClientId });
      }
      if (!existingProd && prod.name && prod.name.trim()) {
        const nameRegex = new RegExp(`^${escapeRegex(prod.name.trim())}$`, 'i');
        if (targetSiteId) {
          existingProd = await Product.findOne({ client_id: targetClientId, site_id: targetSiteId, name: nameRegex });
        }
        if (!existingProd) {
          existingProd = await Product.findOne({ client_id: targetClientId, name: nameRegex });
        }
      }

      if (existingProd) {
        existingProd.certificate_id = savedCert._id.toString();
        if (targetSiteId) existingProd.site_id = targetSiteId;
        existingProd.status = 'active';
        existingProd.source = existingProd.source || 'admin';
        existingProd.application_type = existingProd.application_type || 'Direct';
        if (prod.code && !/^PRD-\d+$/i.test(String(prod.code).trim())) {
          existingProd.code = prod.code;
        }
        if (prod.barcode) existingProd.barcode = prod.barcode;
        if (prod.category) existingProd.category = prod.category;
        if (prod.product_type) existingProd.product_type = prod.product_type;
        if (prod.description) existingProd.description = prod.description;
        if (prod.ingredients && prod.ingredients.length > 0) existingProd.ingredients = prod.ingredients;
        const updated = await existingProd.save();
        createdProductDocs.push(updated);
      } else {
        const newProd = new Product({
          client_id: targetClientId,
          site_id: targetSiteId || undefined,
          certificate_id: savedCert._id.toString(),
          name: prod.name,
          code: prod.code || '',
          barcode: prod.barcode || '',
          category: prod.category || '',
          product_type: prod.product_type || '',
          description: prod.description || '',
          ingredients: prod.ingredients || [],
          status: 'active',
          source: 'admin',
          application_type: 'Direct',
          created_by: req.user._id,
          created_by_name: req.user.full_name || req.user.company_name || req.user.email || 'Admin'
        });
        const savedProd = await newProd.save();
        createdProductDocs.push(savedProd);
      }
    }

    // 8. Send In-App Notification and Email
    if (send_notification !== 'false' && send_notification !== false) {
      await createNotification(
        targetClientId,
        '🏅 Certificate & Products Issued',
        `Your Halal Certificate (${certNumber}) and ${createdProductDocs.length} certified product(s) have been issued directly by HFA.`,
        'success',
        '/certificates'
      );
    }

    if (send_email !== 'false' && send_email !== false && targetClient.email) {
      try {
        await sendEmail({
          to: targetClient.email,
          subject: `🏅 Official Halal Certificate Issued – ${certNumber}`,
          html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:32px;background:#f9fafb">
              <div style="background:linear-gradient(135deg,#15803d,#166534);border-radius:12px;padding:32px;text-align:center;margin-bottom:24px">
                <h1 style="color:white;margin:0">🏅 Halal Certificate Issued</h1>
                <p style="color:#bbf7d0;margin:8px 0 0">Halal Food Authority</p>
              </div>
              <div style="background:white;border-radius:12px;padding:32px">
                <h2 style="color:#166534;margin:0 0 16px">Dear ${targetClient.full_name || targetClient.company_name},</h2>
                <p style="color:#374151">Your official Halal Certificate has been issued for <strong>${targetClient.company_name || targetClient.full_name}</strong>.</p>
                <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:16px;margin:20px 0">
                  <p style="margin:4px 0;color:#166534;font-size:14px"><strong>Certificate Number:</strong> ${certNumber}</p>
                  <p style="margin:4px 0;color:#166534;font-size:14px"><strong>Certificate Type:</strong> ${certificate_type || 'HFA SCHEME'}</p>
                  <p style="margin:4px 0;color:#166534;font-size:14px"><strong>Certified Products:</strong> ${createdProductDocs.length} product(s) registered</p>
                  <p style="margin:4px 0;color:#166534;font-size:14px"><strong>Expiry Date:</strong> ${parsedExpiryDate.toLocaleDateString('en-GB')}</p>
                </div>
                <a href="${getClientUrl()}/certificates" style="display:inline-block;background:linear-gradient(135deg,#15803d,#166534);color:white;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:bold;margin-top:16px">View & Download Certificate</a>
              </div>
            </div>
          `,
        });
      } catch (emailErr) {
        console.error('Direct issue certificate email via Azure failed:', emailErr.message);
      }
    }

    res.status(201).json({
      success: true,
      message: 'Certificate and products issued successfully!',
      certificate: savedCert,
      products: createdProductDocs,
      certificateUrl: certificate_url,
      certificateNumber: certNumber
    });
  } catch (err) {
    console.error('Direct issue certificate failed:', err);
    res.status(500).json({ error: 'Direct certificate issuance failed: ' + err.message });
  }
});


// PUT activate certificate (Requires Certificate Activation Privilege OR Superadmin)
router.put('/:id/activate', authenticateToken, requireActivateDeactivateCertificatePrivilege, async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const isExpired = (cert.status || '').toLowerCase().trim() === 'expired' ||
      (cert.expiry_date && new Date(cert.expiry_date).getTime() < Date.now());
    if (isExpired) {
      return res.status(400).json({ error: 'Expired certificates cannot be activated.' });
    }

    cert.status = 'active';
    cert.is_renewed = false;
    cert.superseded_by = null;
    cert.renewed_by = null;
    cert.revocation_reason = null;
    cert.updated_at = new Date();
    await cert.save();

    res.json({ success: true, message: 'Certificate activated successfully', data: cert });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT deactivate certificate (Requires Certificate Activation Privilege OR Superadmin)
router.put('/:id/deactivate', authenticateToken, requireActivateDeactivateCertificatePrivilege, async (req, res) => {
  try {
    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const isExpired = (cert.status || '').toLowerCase().trim() === 'expired' ||
      (cert.expiry_date && new Date(cert.expiry_date).getTime() < Date.now());
    if (isExpired) {
      return res.status(400).json({ error: 'Expired certificates cannot be deactivated.' });
    }

    cert.status = 'inactive';
    cert.updated_at = new Date();
    await cert.save();

    res.json({ success: true, message: 'Certificate marked as inactive', data: cert });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH / PUT update status generic endpoint
router.patch('/:id/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { status, reason } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required' });

    const cert = await Certificate.findById(req.params.id);
    if (!cert) return res.status(404).json({ error: 'Certificate not found' });

    const isTargetingActiveOrInactive = status === 'active' || status === 'inactive';
    if (isTargetingActiveOrInactive) {
      const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
      if (!isSuperAdmin && !req.user.can_activate_deactivate_certificate) {
        return res.status(403).json({
          error: 'Access denied. You do not have the Certificate Activation / Deactivation Privilege. Only users with this privilege or Superadmin can activate or deactivate certificates.',
        });
      }

      const isExpired = (cert.status || '').toLowerCase().trim() === 'expired' ||
        (cert.expiry_date && new Date(cert.expiry_date).getTime() < Date.now());
      if (isExpired) {
        return res.status(400).json({
          error: `Expired certificates cannot be ${status === 'active' ? 'activated' : 'deactivated'}.`
        });
      }
    }

    cert.status = status;
    if (status === 'active') {
      cert.is_renewed = false;
      cert.superseded_by = null;
      cert.renewed_by = null;
      cert.revocation_reason = null;
    }
    if (status === 'revoked' && reason) {
      cert.revocation_reason = reason;
    }
    cert.updated_at = new Date();
    await cert.save();

    res.json({ success: true, message: `Certificate status updated to ${status}`, data: cert });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT revoke
router.put('/:id/revoke', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { reason } = req.body;
    const data = await Certificate.findByIdAndUpdate(req.params.id, { status: 'revoked', revocation_reason: reason }, { new: true });
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
