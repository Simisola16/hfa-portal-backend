import express from 'express';
import mongoose from 'mongoose';
import ApplicationLogsheet from '../models/ApplicationLogsheet.js';
import ExtensionLogsheet from '../models/ExtensionLogsheet.js';
import Application from '../models/Application.js';
import Audit from '../models/Audit.js';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import SurveillanceSchedule from '../models/SurveillanceSchedule.js';
import { authenticateToken, requireAdmin, userHasRole } from '../middleware/auth.js';
import { emitApplicationUpdate } from '../lib/socket.js';
import { createNotification, notifySignatories } from '../lib/notifications.js';
import { generateHfaId, normalizeHfaTypeCode, generateLogsheetNumber, getLogsheetEffectiveRef } from '../lib/idGenerator.js';
import { fetchKfcRequestedFranchises, syncKfcRequests } from '../lib/kfcIntegration.js';
import dotenv from 'dotenv';
import { getAdminUrl } from '../lib/urls.js';
import { getSuperadminEmails, sendEmail, emailFrom } from '../lib/mailer.js';

dotenv.config();

const router = express.Router();

/**
 * getSignatoryEmails()
 * Reads LOGSHEET_SIGNATORY_EMAILS from .env — a comma-separated list of all
 * HFA internal staff who should receive logsheet signature-request notifications.
 *
 * All addresses receive every notification so that backup/delegate staff covering
 * a role (e.g. a deputy Mufti or acting CEO) are always included.
 * Example in .env:
 *   LOGSHEET_SIGNATORY_EMAILS=mufti@hfa.org,ceo@hfa.org,manager@hfa.org,sharia@hfa.org
 */
function getSignatoryEmails() {
  const raw = process.env.LOGSHEET_SIGNATORY_EMAILS || '';
  return raw.split(',').map(e => e.trim()).filter(Boolean);
}

/**
 * sendSignatoryEmails()
 * Sends a signature-request notification email to every address in LOGSHEET_SIGNATORY_EMAILS.
 * Gracefully skips (logs warning) if no addresses are configured.
 * Returns { sent: number, failed: number }.
 */
async function sendSignatoryEmails({ logsheet, applicationNumber, adminUrl, customEmails, customMessage }) {
  // Also send in-app + VAPID Web Push notifications to committee signatories
  const refLabel = applicationNumber || logsheet?.logsheet_number || logsheet?.direct_ref || 'Logsheet';
  const companyLabel = logsheet?.company_name || 'Applicant Company';
  notifySignatories(
    '✍️ Logsheet Awaiting Signature',
    customMessage || `${companyLabel} (${refLabel}) is ready for your committee signature.`,
    `/logsheet/${logsheet?._id || ''}`
  ).catch(() => {});

  let addresses = [];
  if (customEmails && customEmails.length > 0) {
    addresses = customEmails;
  } else {
    addresses = getSignatoryEmails();
  }

  const superadminEmails = await getSuperadminEmails();
  addresses = Array.from(new Set([...addresses, ...superadminEmails]));

  if (addresses.length === 0) {
    console.warn('[Logsheet] No signatory email addresses provided or configured.');
    return { sent: 0, failed: 0 };
  }

  const loginUrl = `${adminUrl || getAdminUrl()}/login`;
  const companyName = logsheet.company_name || 'the applicant company';
  const appRef = getLogsheetEffectiveRef(logsheet);
  const issueDate = logsheet.issue_date
    ? new Date(logsheet.issue_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'N/A';

  const emailHtml = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
      <div style="background: linear-gradient(135deg, #0e7490, #0891b2); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
        <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
        <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">LogSheet Signature Request</p>
      </div>
      <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
        <h3 style="color: #1e293b; margin-top: 0;">Your Signature is Required</h3>
        <p style="font-size: 14px; color: #475569; line-height: 1.6;">
          A Halal Certification LogSheet has been sent for your review and signature before the application can proceed.
        </p>
        ${customMessage ? `
          <div style="background-color: #fefce8; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 6px; margin: 16px 0;">
            <strong style="color: #854d0e; font-size: 13px;">Message from Admin:</strong>
            <p style="margin: 4px 0 0; color: #713f12; font-size: 13.5px; line-height: 1.4;">${customMessage}</p>
          </div>
        ` : ''}
        <div style="background-color: #f1f5f9; padding: 16px; border-radius: 8px; margin: 20px 0;">
          <h4 style="margin: 0 0 8px 0; color: #334155; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em;">LogSheet Details</h4>
          <table style="width: 100%; font-size: 13.5px; color: #475569; border-collapse: collapse;">
            <tr><td style="padding: 4px 0; font-weight: 600; width: 150px;">Application Ref:</td><td style="padding: 4px 0; font-weight: 700; color: #0e7490;">${appRef}</td></tr>
            <tr><td style="padding: 4px 0; font-weight: 600;">Company:</td><td style="padding: 4px 0;">${companyName}</td></tr>
            <tr><td style="padding: 4px 0; font-weight: 600;">Issue Date:</td><td style="padding: 4px 0;">${issueDate}</td></tr>
            <tr><td style="padding: 4px 0; font-weight: 600;">Audit Type:</td><td style="padding: 4px 0;">${logsheet.audit_type || 'New'}</td></tr>
          </table>
        </div>
        <p style="font-size: 13px; color: #64748b; line-height: 1.5;">
          Please log in to the HFA Admin Portal to review and sign the logsheet. If another authorised staff member is covering your role, they may sign on your behalf.
        </p>
        <div style="text-align: center; margin-top: 24px;">
          <a href="${loginUrl}" style="display: inline-block; padding: 12px 28px; background-color: #0e7490; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px; box-shadow: 0 4px 6px -1px rgba(14, 116, 144, 0.2);">
            Log In to Sign LogSheet
          </a>
        </div>
      </div>
    </div>
  `;

  let sent = 0;
  let failed = 0;

  for (const address of addresses) {
    try {
      await sendEmail({
        to: address,
        subject: `LogSheet Signature Required — ${appRef} (${companyName})`,
        html: emailHtml,
      });
      sent++;
    } catch (err) {
      console.error(`[Logsheet] Failed to send email to ${address}:`, err.message);
      failed++;
    }
  }

  return { sent, failed };
}

/**
 * Access control:
 * Clients must NOT be able to view logsheet content via any API route.
 * Admin (and any internal staff/signers if they have admin role) only.
 */
function rejectClients(req, res) {
  if (req.user?.role === 'client') {
    return res.status(403).json({ error: 'Access denied' });
  }
  return null;
}

// GET /api/application-logsheets/direct-history (Admin only)
router.get('/direct-history', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const filter = { source_type: 'direct' };
    if (req.query.type && req.query.type !== 'all') {
      filter.logsheet_type = req.query.type;
    }
    const logsheets = await ApplicationLogsheet.find(filter)
      .select('-products_list -document_urls -audit_reports -nc_reports_files')
      .populate('client_id', 'full_name company_name email phone address')
      .populate('site_id', 'name address')
      .populate('created_by', 'full_name email role username')
      .sort({ created_at: -1, createdAt: -1 })
      .lean();
    res.json({ data: logsheets });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/application-logsheets/direct (Admin only - creates direct logsheet without application)
router.post('/direct', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    if (!isSuperAdmin && !req.user.can_create_direct_logsheet) {
      return res.status(403).json({ error: 'Access denied. You do not have the Direct Logsheet Privilege required to create direct logsheets.' });
    }

    const {
      logsheet_type = 'application',
      existing_certificate_number,
      extension_duration_type,
      extension_days,
      extension_reason,
      extended_expiry_date,
      addon_type,
      raw_materials_approved,
      cross_contamination_risk,
      formulation_checked,
      lab_test_required,
      initial_approval_stage,
      decision_type,
      client_id,
      new_client,
      site_id,
      site_name,
      company_name,
      company_address,
      manufacturing_address,
      contact_person,
      contact_email,
      certificate_standard,
      certificate_type,
      suggested_certificate_type,
      scope,
      nature_of_business,
      product_category,
      product_name,
      product_code,
      products_list,
      issue_date,
      expiry_date,
      current_cycle_start,
      original_cycle_start,
      next_surveillance_due_date,
      audit_type,
      audit_date,
      auditors,
      ncs_close,
      docs_satisfactory,
      pork_free_statement,
      reviewed_by,
      reviewer_name,
      review_date,
      annual_certificate,
      batch_certificate,
      new_products_only,
      new_site_line,
      is_new_client,
      agreement_signed,
      status_date,
      comment,
      document_urls,
      audit_reports,
      nc_reports_files,
      role,
      signature_url,
      signature_name,
      kfc_franchise_name,
      kfc_request_ids,
      send_signatory_notifications = true
    } = req.body;

    let resolvedClientId = client_id;

    // Quick-create client if requested
    if (new_client && !client_id) {
      const { full_name, email, phone, address, postcode, country, company_name: newCompName } = new_client;
      if (!email?.trim()) {
        return res.status(400).json({ error: 'Client email is required for new client creation.' });
      }
      let existingUser = await User.findOne({ email: email.trim().toLowerCase() });
      if (!existingUser) {
        const autoPass = `HFA${Math.random().toString(36).slice(-8)}!`;
        existingUser = new User({
          full_name: full_name?.trim() || newCompName?.trim() || 'Client',
          email: email.trim().toLowerCase(),
          company_name: newCompName?.trim() || full_name?.trim() || '',
          phone,
          address,
          postcode,
          country: country || 'United Kingdom',
          password: autoPass,
          role: 'client',
          is_verified: true,
          is_active: true
        });
        await existingUser.save();
      }
      resolvedClientId = existingUser._id;
    }

    let logsheet;
    const directTargetId = req.body.logsheet_id || req.body.direct_id || req.body._id;
    if (directTargetId && mongoose.Types.ObjectId.isValid(directTargetId)) {
      logsheet = await ApplicationLogsheet.findById(directTargetId);
    }

    const directRef = logsheet?.direct_ref || logsheet?.logsheet_number || generateHfaId(company_name || 'DL', normalizeHfaTypeCode(logsheet_type || 'NE'));

    if (logsheet) {
      logsheet.direct_ref = directRef;
      logsheet.logsheet_number = directRef;
      logsheet.certificate_standard = certificate_standard || certificate_type || logsheet.certificate_standard || 'GSO MEAT';
      logsheet.certificate_type = certificate_type || certificate_standard || logsheet.certificate_type || logsheet.certificate_standard || 'GSO MEAT';
      logsheet.suggested_certificate_type = suggested_certificate_type || logsheet.certificate_type || logsheet.certificate_standard;
      logsheet.scope = scope !== undefined ? scope : logsheet.scope;
      if (resolvedClientId) logsheet.client_id = resolvedClientId;
      if (site_id) logsheet.site_id = site_id;
      logsheet.existing_certificate_number = existing_certificate_number !== undefined ? existing_certificate_number : logsheet.existing_certificate_number;
      if (logsheet_type === 'extension' || logsheet.logsheet_type === 'extension') {
        logsheet.extension_duration_type = extension_duration_type || logsheet.extension_duration_type;
        logsheet.extension_days = extension_days !== undefined ? extension_days : logsheet.extension_days;
        logsheet.extension_reason = extension_reason !== undefined ? extension_reason : logsheet.extension_reason;
        if (extended_expiry_date) logsheet.extended_expiry_date = extended_expiry_date;
      } else {
        logsheet.extension_duration_type = undefined;
        logsheet.extension_days = undefined;
        logsheet.extension_reason = undefined;
        logsheet.extended_expiry_date = undefined;
      }
      logsheet.addon_type = addon_type || logsheet.addon_type;
      logsheet.raw_materials_approved = raw_materials_approved || logsheet.raw_materials_approved;
      logsheet.cross_contamination_risk = cross_contamination_risk || logsheet.cross_contamination_risk;
      logsheet.formulation_checked = formulation_checked || logsheet.formulation_checked;
      logsheet.lab_test_required = lab_test_required || logsheet.lab_test_required;
      logsheet.initial_approval_stage = initial_approval_stage || logsheet.initial_approval_stage;
      logsheet.decision_type = decision_type || logsheet.decision_type;
      logsheet.site_name = site_name !== undefined ? site_name : logsheet.site_name;
      logsheet.company_name = company_name !== undefined ? company_name : logsheet.company_name;
      logsheet.company_address = company_address !== undefined ? company_address : logsheet.company_address;
      logsheet.manufacturing_address = manufacturing_address !== undefined ? manufacturing_address : logsheet.manufacturing_address;
      logsheet.contact_person = contact_person !== undefined ? contact_person : logsheet.contact_person;
      logsheet.contact_email = contact_email !== undefined ? contact_email : logsheet.contact_email;
      logsheet.nature_of_business = nature_of_business !== undefined ? nature_of_business : logsheet.nature_of_business;
      logsheet.product_category = product_category !== undefined ? product_category : logsheet.product_category;
      logsheet.product_name = product_name !== undefined ? product_name : logsheet.product_name;
      logsheet.product_code = product_code !== undefined ? product_code : logsheet.product_code;
      if (Array.isArray(products_list)) logsheet.products_list = products_list;
      if (issue_date) logsheet.issue_date = issue_date;
      if (expiry_date) logsheet.expiry_date = expiry_date;
      if (current_cycle_start) logsheet.current_cycle_start = current_cycle_start;
      if (original_cycle_start) logsheet.original_cycle_start = original_cycle_start;
      if (next_surveillance_due_date) logsheet.next_surveillance_due_date = next_surveillance_due_date;
      logsheet.audit_type = audit_type !== undefined ? audit_type : logsheet.audit_type;
      if (audit_date) logsheet.audit_date = audit_date;
      logsheet.auditors = auditors !== undefined ? auditors : logsheet.auditors;
      logsheet.ncs_close = ncs_close !== undefined ? ncs_close : logsheet.ncs_close;
      logsheet.docs_satisfactory = docs_satisfactory !== undefined ? docs_satisfactory : logsheet.docs_satisfactory;
      logsheet.pork_free_statement = pork_free_statement !== undefined ? pork_free_statement : logsheet.pork_free_statement;
      logsheet.reviewed_by = reviewed_by !== undefined ? reviewed_by : logsheet.reviewed_by;
      logsheet.reviewer_name = reviewer_name !== undefined ? reviewer_name : logsheet.reviewer_name;
      if (review_date) logsheet.review_date = review_date;
      logsheet.annual_certificate = annual_certificate || logsheet.annual_certificate;
      logsheet.batch_certificate = batch_certificate || logsheet.batch_certificate;
      logsheet.new_products_only = new_products_only || logsheet.new_products_only;
      logsheet.new_site_line = new_site_line || logsheet.new_site_line;
      logsheet.new_client = is_new_client || logsheet.new_client;
      logsheet.agreement_signed = agreement_signed || logsheet.agreement_signed;
      if (status_date) logsheet.status_date = status_date;
      logsheet.comment = comment !== undefined ? comment : logsheet.comment;
      if (Array.isArray(document_urls)) logsheet.document_urls = document_urls;
      if (Array.isArray(audit_reports)) logsheet.audit_reports = audit_reports;
      if (Array.isArray(nc_reports_files)) logsheet.nc_reports_files = nc_reports_files;

      if (req.body.clear_signatures === true && !req.body.is_redo) {
        logsheet.mufti_signature = null;
        logsheet.mufti_sign_name = null;
        logsheet.mufti_sign_date = null;
        logsheet.ceo_signature = null;
        logsheet.ceo_sign_name = null;
        logsheet.ceo_sign_date = null;
        logsheet.manager_signature = null;
        logsheet.manager_sign_name = null;
        logsheet.manager_sign_date = null;
        logsheet.mufti2_signature = null;
        logsheet.mufti2_sign_name = null;
        logsheet.mufti2_sign_date = null;
        logsheet.status = 'Waiting for Signature';
      }
      logsheet.updated_at = new Date();
    } else {
      logsheet = new ApplicationLogsheet({
        source_type: 'direct',
        logsheet_type: logsheet_type || 'application',
        direct_ref: directRef,
        logsheet_number: directRef,
        certificate_standard: certificate_standard || certificate_type || 'GSO MEAT',
        certificate_type: certificate_type || certificate_standard || 'GSO MEAT',
        suggested_certificate_type: suggested_certificate_type || certificate_type || certificate_standard || 'GSO MEAT',
        scope: scope || 'Halal Certification Operations',
        client_id: resolvedClientId || undefined,
        site_id: site_id || undefined,
        created_by: req.user._id,

        existing_certificate_number: logsheet_type === 'extension' ? (existing_certificate_number || '') : undefined,
        extension_duration_type: logsheet_type === 'extension' ? (extension_duration_type || '30_days') : undefined,
        extension_days: logsheet_type === 'extension' ? (extension_days || 30) : undefined,
        extension_reason: logsheet_type === 'extension' ? (extension_reason || '') : undefined,
        extended_expiry_date: logsheet_type === 'extension' ? (extended_expiry_date || undefined) : undefined,

        addon_type: addon_type || 'New Products',
        raw_materials_approved: raw_materials_approved || 'Yes',
        cross_contamination_risk: cross_contamination_risk || 'None',

        formulation_checked: formulation_checked || 'Yes',
        lab_test_required: lab_test_required || 'No',
        initial_approval_stage: initial_approval_stage || 'Stage 1 - Desk Review',
        decision_type: decision_type || 'Approved',

        site_name: site_name || 'Main Manufacturing Site',
        company_name: company_name || 'Company',
        company_address: company_address || '',
        manufacturing_address: manufacturing_address || '',
        contact_person: contact_person || '',
        contact_email: contact_email || '',
        issue_date: issue_date || new Date(),
        expiry_date: expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        nature_of_business: nature_of_business || 'Halal Food Production',
        product_category: product_category || 'Halal Certified',
        product_name: product_name || (Array.isArray(products_list) && products_list.length > 0 ? products_list.map(p => p.name).filter(Boolean).join(', ') : ''),
        product_code: product_code || '',
        products_list: Array.isArray(products_list) ? products_list : [],
        current_cycle_start: current_cycle_start || issue_date || new Date(),
        original_cycle_start: original_cycle_start || current_cycle_start || issue_date || new Date(),
        next_surveillance_due_date: next_surveillance_due_date || undefined,
        document_urls: Array.isArray(document_urls) ? document_urls : [],
        audit_reports: Array.isArray(audit_reports) ? audit_reports : [],
        nc_reports_files: Array.isArray(nc_reports_files) ? nc_reports_files : [],

        audit_type: audit_type || (logsheet_type === 'extension' ? 'Certificate Extension Review' : logsheet_type === 'addon' ? 'Add-on Product / Scope Review' : logsheet_type === 'initial_product' ? 'Initial Product Evaluation' : logsheet_type === 'surveillance' ? 'Surveillance' : 'Direct Logsheet Review'),
        audit_date: audit_date || new Date(),
        auditors: auditors || req.user.full_name || 'HFA Lead Auditor',
        ncs_close: ncs_close || 'N/A - Direct Logsheet Review',
        docs_satisfactory: docs_satisfactory || 'Satisfactory - all product specifications and formulations verified',
        pork_free_statement: pork_free_statement || 'Confirmed - signed pork-free declaration in place',
        reviewed_by: reviewed_by || req.user.full_name || 'HFA Technical Reviewer',
        reviewer_name: reviewer_name || req.user.full_name || 'HFA Technical Reviewer',
        review_date: review_date || new Date(),

        annual_certificate: annual_certificate || 'Yes',
        batch_certificate: batch_certificate || 'No',
        new_products_only: new_products_only || 'No',
        new_site_line: new_site_line || 'No',
        new_client: (is_new_client === 'Yes' || is_new_client === true) ? 'Yes' : 'No',
        agreement_signed: agreement_signed || 'Yes',
        status_date: status_date || new Date(),

        comment: comment !== undefined ? comment : '',
        status: 'Waiting for Signature'
      });
    }

    // Apply immediate role signature if provided and user has signature privilege
    if (role && signature_url) {
      const signerRoles = Array.isArray(req.user?.roles) && req.user.roles.length > 0
        ? req.user.roles
        : (req.user?.role ? [req.user.role] : []);
      const signerIsSuperAdmin = signerRoles.includes('superadmin') || req.user?.role === 'superadmin';
      const signerHasSignaturePrivilege = signerIsSuperAdmin || Boolean(req.user?.can_sign_logsheet);

      if (signerHasSignaturePrivilege) {
        const signerName = signature_name || req.user.full_name || req.user.username || 'Authorized Signatory';
        const roleLower = role.toLowerCase();
        if (roleLower === 'mufti') {
          logsheet.mufti_signature = signature_url;
          logsheet.mufti_sign_name = signerName;
          logsheet.mufti_sign_date = new Date();
        } else if (roleLower === 'ceo') {
          logsheet.ceo_signature = signature_url;
          logsheet.ceo_sign_name = signerName;
          logsheet.ceo_sign_date = new Date();
        } else if (roleLower === 'manager') {
          logsheet.manager_signature = signature_url;
          logsheet.manager_sign_name = signerName;
          logsheet.manager_sign_date = new Date();
        } else if (roleLower === 'mufti2') {
          logsheet.mufti2_signature = signature_url;
          logsheet.mufti2_sign_name = signerName;
          logsheet.mufti2_sign_date = new Date();
        }
      }
    }

    await logsheet.save();

    // Send signatory notification emails
    let emailNote = '';
    if (send_signatory_notifications) {
      const adminUrl = getAdminUrl();
      const emailResult = await sendSignatoryEmails({
        logsheet,
        applicationNumber: directRef,
        adminUrl,
        customMessage: `Direct Logsheet #${directRef} has been initiated for ${company_name} and is ready for committee review & signatures.`
      });
      emailNote = emailResult.sent > 0
        ? `Signature notifications sent to ${emailResult.sent} signatory address(es).`
        : 'No signatory email addresses configured.';
    }

    res.status(201).json({
      data: logsheet,
      message: 'Direct Logsheet created successfully and placed in waiting for signature queue.',
      emailNote
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/application-logsheets/kfc/requested-franchises
// Returns ONLY KFC franchises that have requested products from kfchq / kfc_admin (cross-backend proxy)
router.get('/kfc/requested-franchises', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    const hasKfcAccess = isSuperAdmin || Boolean(req.user.can_create_kfc_logsheet) || Boolean(req.user.can_sign_logsheet);
    if (!hasKfcAccess) {
      return res.status(403).json({ error: 'Access denied. KFC Logsheet Privilege required.' });
    }

    const includeCompleted = req.query.includeCompleted === 'true' || req.query.includeCompleted === '1';
    const [summary, localKfcLogs] = await Promise.all([
      fetchKfcRequestedFranchises({ includeCompleted }),
      ApplicationLogsheet.find({
        $or: [{ is_kfc: true }, { source_type: 'kfc' }, { logsheet_type: 'kfc' }],
        kfc_request_ids: { $exists: true, $ne: [] }
      }).select('_id direct_ref logsheet_number status kfc_request_ids').sort({ createdAt: -1 }).lean()
    ]);

    const logByReqId = new Map();
    for (const log of localKfcLogs) {
      for (const rid of (log.kfc_request_ids || [])) {
        const key = String(rid);
        if (!logByReqId.has(key)) {
          logByReqId.set(key, {
            id: String(log._id),
            ref: log.logsheet_number || log.direct_ref || `KFC-${String(log._id).slice(-6).toUpperCase()}`,
            status: log.status || 'Waiting for Signature'
          });
        }
      }
    }

    const enrichedFranchises = (summary.franchises || []).map(fran => {
      const enrichedProducts = (fran.products || []).map(p => {
        const localLog = logByReqId.get(String(p.requestId));
        if (!localLog) return p;
        return {
          ...p,
          hfaLogsheetId: p.hfaLogsheetId || localLog.id,
          hfaLogsheetRef: p.hfaLogsheetRef || localLog.ref,
          hfaLogsheetStatus: p.hfaLogsheetStatus || localLog.status,
          isCompleted: p.isCompleted || localLog.status === 'Completed'
        };
      });
      const visibleProducts = includeCompleted ? enrichedProducts : enrichedProducts.filter(p => !p.isCompleted);
      return {
        ...fran,
        products: visibleProducts,
        totalProducts: visibleProducts.length,
        pendingCount: visibleProducts.filter(p => !p.isCompleted).length
      };
    }).filter(fran => fran.products.length > 0);

    res.json({
      data: enrichedFranchises,
      meta: {
        totalFranchises: enrichedFranchises.length,
        totalProducts: enrichedFranchises.reduce((s, f) => s + f.totalProducts, 0),
        totalCompletedProducts: summary.totalCompletedProducts || 0,
        source: summary.source || 'kfc-api'
      }
    });
  } catch (err) {
    console.error('[KFC Logsheet] Failed to fetch requested franchises:', err.message);
    res.status(502).json({ error: `Unable to fetch KFC product requests: ${err.message}` });
  }
});

// POST /api/application-logsheets/kfc (Admin only with KFC Logsheet privilege)
router.post('/kfc', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    if (!isSuperAdmin && !req.user.can_create_kfc_logsheet) {
      return res.status(403).json({ error: 'Access denied. You do not have the KFC Logsheet Privilege required to create or edit KFC logsheets.' });
    }

    const {
      client_id,
      site_id,
      site_name,
      company_name,
      company_address,
      manufacturing_address,
      contact_person,
      contact_email,
      certificate_standard = 'KFC Logsheet',
      certificate_type = 'KFC Logsheet',
      suggested_certificate_type = 'KFC Logsheet',
      scope = 'KFC Halal Operations & Products',
      nature_of_business = 'Halal Fast Food Operations & Poultry Supply',
      product_category = 'KFC Menu & Halal Ingredients',
      product_name,
      product_code,
      products_list,
      issue_date,
      expiry_date,
      current_cycle_start,
      original_cycle_start,
      audit_type = 'KFC Audit',
      audit_date,
      auditors,
      ncs_close,
      docs_satisfactory,
      pork_free_statement,
      reviewed_by,
      reviewer_name,
      review_date,
      annual_certificate = 'Yes',
      batch_certificate = 'No',
      new_products_only = 'No',
      new_site_line = 'No',
      is_new_client = 'No',
      agreement_signed = 'Yes',
      status_date,
      comment,
      document_urls,
      audit_reports,
      nc_reports_files,
      role,
      signature_url,
      signature_name,
      kfc_franchise_name,
      kfc_request_ids,
      send_signatory_notifications = true
    } = req.body;

    let logsheet;
    const targetId = req.body.logsheet_id || req.body._id || req.body.id;
    if (targetId && mongoose.Types.ObjectId.isValid(targetId)) {
      logsheet = await ApplicationLogsheet.findById(targetId);
    }

    const directRef = logsheet?.direct_ref || logsheet?.logsheet_number || `KFC-${Date.now().toString().slice(-6)}`;

    if (logsheet) {
      Object.assign(logsheet, {
        direct_ref: directRef,
        logsheet_number: directRef,
        site_name: site_name !== undefined ? site_name : logsheet.site_name,
        company_name: company_name !== undefined ? company_name : logsheet.company_name,
        company_address: company_address !== undefined ? company_address : logsheet.company_address,
        manufacturing_address: manufacturing_address !== undefined ? manufacturing_address : logsheet.manufacturing_address,
        contact_person: contact_person !== undefined ? contact_person : logsheet.contact_person,
        contact_email: contact_email !== undefined ? contact_email : logsheet.contact_email,
        nature_of_business: nature_of_business !== undefined ? nature_of_business : logsheet.nature_of_business,
        product_category: product_category !== undefined ? product_category : logsheet.product_category,
        product_name: product_name !== undefined ? product_name : logsheet.product_name,
        product_code: product_code !== undefined ? product_code : logsheet.product_code,
        issue_date: issue_date || logsheet.issue_date,
        expiry_date: expiry_date || logsheet.expiry_date,
        current_cycle_start: current_cycle_start || logsheet.current_cycle_start,
        original_cycle_start: original_cycle_start || logsheet.original_cycle_start,
        audit_type: audit_type || logsheet.audit_type,
        audit_date: audit_date || logsheet.audit_date,
        auditors: auditors !== undefined ? auditors : logsheet.auditors,
        ncs_close: ncs_close !== undefined ? ncs_close : logsheet.ncs_close,
        docs_satisfactory: docs_satisfactory !== undefined ? docs_satisfactory : logsheet.docs_satisfactory,
        pork_free_statement: pork_free_statement !== undefined ? pork_free_statement : logsheet.pork_free_statement,
        reviewed_by: reviewed_by !== undefined ? reviewed_by : logsheet.reviewed_by,
        reviewer_name: reviewer_name !== undefined ? reviewer_name : logsheet.reviewer_name,
        review_date: review_date || logsheet.review_date,
        annual_certificate: annual_certificate || logsheet.annual_certificate,
        batch_certificate: batch_certificate || logsheet.batch_certificate,
        new_products_only: new_products_only || logsheet.new_products_only,
        new_site_line: new_site_line || logsheet.new_site_line,
        new_client: (is_new_client === 'Yes' || is_new_client === true) ? 'Yes' : 'No',
        agreement_signed: agreement_signed || logsheet.agreement_signed,
        status_date: status_date || logsheet.status_date,
        comment: comment !== undefined ? comment : logsheet.comment,
        source_type: 'kfc',
        logsheet_type: 'kfc',
        is_kfc: true,
        certificate_type: 'KFC Logsheet',
        certificate_standard: 'KFC Logsheet',
        suggested_certificate_type: 'KFC Logsheet',
        updated_at: new Date()
      });
      if (Array.isArray(document_urls)) logsheet.document_urls = document_urls;
      if (Array.isArray(audit_reports)) logsheet.audit_reports = audit_reports;
      if (Array.isArray(products_list)) logsheet.products_list = products_list;
      if (kfc_franchise_name !== undefined) logsheet.kfc_franchise_name = kfc_franchise_name;
      if (Array.isArray(kfc_request_ids)) logsheet.kfc_request_ids = kfc_request_ids.map(String).filter(Boolean);
      if (req.body.clear_signatures === true && !req.body.is_redo) {
        logsheet.mufti_signature = null;
        logsheet.mufti_sign_name = null;
        logsheet.mufti_sign_date = null;
        logsheet.ceo_signature = null;
        logsheet.ceo_sign_name = null;
        logsheet.ceo_sign_date = null;
        logsheet.manager_signature = null;
        logsheet.manager_sign_name = null;
        logsheet.manager_sign_date = null;
        logsheet.mufti2_signature = null;
        logsheet.mufti2_sign_name = null;
        logsheet.mufti2_sign_date = null;
        logsheet.status = 'Waiting for Signature';
      }
    } else {
      logsheet = new ApplicationLogsheet({
        source_type: 'kfc',
        logsheet_type: 'kfc',
        is_kfc: true,
        kfc_franchise_name: kfc_franchise_name || company_name || '',
        kfc_request_ids: Array.isArray(kfc_request_ids) ? kfc_request_ids.map(String).filter(Boolean) : [],
        direct_ref: directRef,
        logsheet_number: directRef,
        certificate_standard: 'KFC Logsheet',
        certificate_type: 'KFC Logsheet',
        suggested_certificate_type: 'KFC Logsheet',
        scope: scope || 'KFC Halal Operations & Products',
        client_id: client_id || undefined,
        site_id: site_id || undefined,
        created_by: req.user._id,
        site_name: site_name || 'KFC Branch / Production Facility',
        company_name: company_name || 'KFC',
        company_address: company_address || '',
        manufacturing_address: manufacturing_address || '',
        contact_person: contact_person || '',
        contact_email: contact_email || '',
        issue_date: issue_date || new Date(),
        expiry_date: expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        nature_of_business: nature_of_business || 'Halal Fast Food Operations & Poultry Supply',
        product_category: product_category || 'KFC Menu & Halal Ingredients',
        product_name: product_name || (Array.isArray(products_list) && products_list.length > 0 ? products_list.map(p => p.name).filter(Boolean).join(', ') : ''),
        product_code: product_code || '',
        products_list: Array.isArray(products_list) ? products_list : [],
        current_cycle_start: current_cycle_start || issue_date || new Date(),
        original_cycle_start: original_cycle_start || current_cycle_start || issue_date || new Date(),
        document_urls: Array.isArray(document_urls) ? document_urls : [],
        audit_reports: Array.isArray(audit_reports) ? audit_reports : [],
        nc_reports_files: Array.isArray(nc_reports_files) ? nc_reports_files : [],
        audit_type: audit_type || 'KFC Audit',
        audit_date: audit_date || new Date(),
        auditors: auditors || req.user.full_name || 'HFA Lead Auditor',
        ncs_close: ncs_close || 'N/A - KFC Logsheet Review',
        docs_satisfactory: docs_satisfactory || 'Satisfactory - all KFC product specifications and formulations verified',
        pork_free_statement: pork_free_statement || 'Confirmed - signed pork-free declaration in place',
        reviewed_by: reviewed_by || req.user.full_name || 'HFA Technical Committee',
        reviewer_name: reviewer_name || req.user.full_name || 'Lead Technical Reviewer',
        review_date: review_date || new Date(),
        annual_certificate: annual_certificate || 'Yes',
        batch_certificate: batch_certificate || 'No',
        new_products_only: new_products_only || 'No',
        new_site_line: new_site_line || 'No',
        new_client: (is_new_client === 'Yes' || is_new_client === true) ? 'Yes' : 'No',
        agreement_signed: agreement_signed || 'Yes',
        status_date: status_date || new Date(),
        comment: comment !== undefined ? comment : '',
        status: 'Waiting for Signature'
      });
    }

    if (role && signature_url) {
      const signerRoles = Array.isArray(req.user?.roles) && req.user.roles.length > 0 ? req.user.roles : (req.user?.role ? [req.user.role] : []);
      const signerIsSuperAdmin = signerRoles.includes('superadmin') || req.user?.role === 'superadmin';
      const signerHasSignaturePrivilege = signerIsSuperAdmin || Boolean(req.user?.can_sign_logsheet);
      if (signerHasSignaturePrivilege) {
        const signerName = signature_name || req.user.full_name || req.user.username || 'Authorized Signatory';
        const roleLower = role.toLowerCase();
        if (roleLower === 'mufti') {
          logsheet.mufti_signature = signature_url;
          logsheet.mufti_sign_name = signerName;
          logsheet.mufti_sign_date = new Date();
        } else if (roleLower === 'ceo') {
          logsheet.ceo_signature = signature_url;
          logsheet.ceo_sign_name = signerName;
          logsheet.ceo_sign_date = new Date();
        } else if (roleLower === 'manager') {
          logsheet.manager_signature = signature_url;
          logsheet.manager_sign_name = signerName;
          logsheet.manager_sign_date = new Date();
        } else if (roleLower === 'mufti2') {
          logsheet.mufti2_signature = signature_url;
          logsheet.mufti2_sign_name = signerName;
          logsheet.mufti2_sign_date = new Date();
        }
      }
    }

    await logsheet.save();

    if (Array.isArray(logsheet.kfc_request_ids) && logsheet.kfc_request_ids.length > 0) {
      await syncKfcRequests({
        requestIds: logsheet.kfc_request_ids,
        logsheetId: String(logsheet._id),
        logsheetRef: directRef,
        logsheetStatus: logsheet.status || 'Waiting for Signature',
        approvedProducts: logsheet.products_list || []
      });
    }

    if (send_signatory_notifications) {
      const adminUrl = getAdminUrl();
      await sendSignatoryEmails({
        logsheet,
        applicationNumber: directRef,
        adminUrl,
        customMessage: `🍗 KFC Logsheet #${directRef} has been initiated for ${company_name || 'KFC'} and is ready for committee review & signatures.`
      }).catch(e => console.warn('[Logsheet] Signatory email error:', e.message));
    }

    res.status(201).json({
      data: logsheet,
      message: '🍗 KFC Logsheet created successfully and placed in waiting for signature queue.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/application-logsheets/application/:appId
router.get('/application/:appId', authenticateToken, async (req, res) => {
  try {
    const clientReject = rejectClients(req, res);
    if (clientReject) return;

    const appId = req.params.appId;
    const isObjId = mongoose.Types.ObjectId.isValid(appId);

    const app = await Application.findById(appId).lean();

    const logsheets = await ApplicationLogsheet.find({
      $or: [
        { application_id: appId },
        ...(isObjId ? [{ application_id: new mongoose.Types.ObjectId(appId) }] : []),
        ...(app?.logsheet_id ? [{ _id: app.logsheet_id }] : [])
      ]
    })
      .populate('client_id', 'full_name company_name email')
      .populate('site_id', 'name address')
      .sort({ created_at: -1, createdAt: -1 })
      .lean();

    const mainLogsheet = logsheets.find(l => {
      if (l.source_type === 'initial_product_application' || l.source_type === 'addon_application') return false;
      if (l.initial_product_application_id || l.addon_application_id) return false;
      if (l.audit_type === 'Initial Product Evaluation') return false;
      return true;
    }) || null;

    if (mainLogsheet) {
      if (!mainLogsheet.logsheet_number) {
        mainLogsheet.logsheet_number = mainLogsheet.direct_ref || (mainLogsheet.legacy_id ? (String(mainLogsheet.legacy_id).toUpperCase().startsWith('LOG-') ? mainLogsheet.legacy_id : `LOG-${mainLogsheet.legacy_id}`) : `LOG-${String(mainLogsheet._id).slice(-6).toUpperCase()}`);
      }
      if (!mainLogsheet.direct_ref) {
        mainLogsheet.direct_ref = mainLogsheet.logsheet_number;
      }
    }

    res.json({ data: mainLogsheet });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/application-logsheets
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      application_id,
      client_id,
      site_id,
      _id,
      id,
      initial_product_application_id,
      addon_application_id,
      source_type,
      ...logsheetData
    } = req.body;
    const isObjId = mongoose.Types.ObjectId.isValid(application_id);

    const allLogsheets = await ApplicationLogsheet.find({
      $or: [
        { application_id },
        ...(isObjId ? [{ application_id: new mongoose.Types.ObjectId(application_id) }] : [])
      ]
    });

    let logsheet = allLogsheets.find(l => {
      if (l.source_type === 'initial_product_application' || l.source_type === 'addon_application') return false;
      if (l.initial_product_application_id || l.addon_application_id) return false;
      if (l.audit_type === 'Initial Product Evaluation') return false;
      return true;
    });

    const clientIdVal = (client_id && typeof client_id === 'object') ? client_id._id : client_id;
    const siteIdVal = (site_id && typeof site_id === 'object') ? site_id._id : site_id;

    // CRITICAL BUSINESS RULE: Audit must be completed and NC closed before LogSheet!
    if (!logsheet && application_id && !req.body.force) {
      const targetApp = await Application.findById(application_id);
      if (targetApp) {
        const targetAudits = await Audit.find({ application_id });
        const appNcs = Array.isArray(targetApp.nc_reports) ? targetApp.nc_reports : [];
        const auditNcs = targetAudits.flatMap(a => Array.isArray(a.nc_reports) ? a.nc_reports : []);
        const allNcs = [...appNcs, ...auditNcs];

        const hasOpenNc = targetApp.status === 'nc_flagged' ||
          allNcs.some(nc => nc.status && nc.status !== 'closed') ||
          targetAudits.some(a => Boolean(a.nc_text && !a.nc_closed) || a.status === 'nc_flagged');

        if (hasOpenNc) {
          return res.status(400).json({
            error: 'Non-Conformances (NC) must be completed and closed before creating a LogSheet for this application.'
          });
        }

        const isAuditDone = targetAudits.some(a => ['audit_completed', 'completed', 'audit_successful'].includes(a.status)) ||
          ['audit_completed', 'audit_successful', 'nc_closed', 'logsheet_created', 'logsheet_signed', 'application_successful'].includes(targetApp.status);

        if (!isAuditDone && targetApp.application_type !== 'extension') {
          return res.status(400).json({
            error: 'The facility audit must be completed and NC verified before a LogSheet can be created.'
          });
        }
      }
    }

    if (logsheet) {
      delete logsheetData.__v;
      delete logsheetData._id;
      delete logsheetData.id;
      delete logsheetData.createdAt;
      delete logsheetData.updatedAt;
      delete logsheetData.created_at;
      delete logsheetData.updated_at;

      const updatePayload = {
        ...logsheetData,
        source_type: 'application',
        initial_product_application_id: undefined,
        addon_application_id: undefined,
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
        if (logsheet.status && logsheet.status !== 'Waiting for Signature') {
          updatePayload.status = logsheet.status;
        }
      }

      if (clientIdVal) updatePayload.client_id = clientIdVal;
      if (siteIdVal) updatePayload.site_id = siteIdVal;
      if (!logsheet.created_by) updatePayload.created_by = req.user._id;

      if (!logsheet.logsheet_number) {
        updatePayload.logsheet_number = logsheet.direct_ref || (logsheet.legacy_id ? (String(logsheet.legacy_id).toUpperCase().startsWith('LOG-') ? logsheet.legacy_id : `LOG-${logsheet.legacy_id}`) : `LOG-${String(logsheet._id).slice(-6).toUpperCase()}`);
      }
      if (!logsheet.direct_ref) {
        updatePayload.direct_ref = updatePayload.logsheet_number || logsheet.logsheet_number;
      }

      logsheet = await ApplicationLogsheet.findByIdAndUpdate(
        logsheet._id,
        { $set: updatePayload },
        { new: true, runValidators: false }
      );
    } else {
      delete logsheetData.__v;
      delete logsheetData._id;
      delete logsheetData.id;
      delete logsheetData.createdAt;
      delete logsheetData.updatedAt;
      delete logsheetData.created_at;
      delete logsheetData.updated_at;

      const generatedRef = logsheetData.direct_ref || logsheetData.logsheet_number || `LOG-${Date.now().toString().slice(-6)}`;
      logsheet = new ApplicationLogsheet({
        application_id,
        client_id: clientIdVal,
        site_id: siteIdVal,
        source_type: 'application',
        created_by: req.user._id,
        direct_ref: generatedRef,
        logsheet_number: generatedRef,
        ...logsheetData
      });
      if (!logsheet.created_by) logsheet.created_by = req.user._id;
      logsheet.initial_product_application_id = undefined;
      logsheet.addon_application_id = undefined;
      await logsheet.save();
    }

    // Clean up any duplicate main application logsheets
    if (application_id) {
      await ApplicationLogsheet.deleteMany({
        $or: [
          { application_id },
          ...(isObjId ? [{ application_id: new mongoose.Types.ObjectId(application_id) }] : [])
        ],
        source_type: 'application',
        _id: { $ne: logsheet._id }
      });
    }

    // Update application status to logsheet_created
    const app = await Application.findByIdAndUpdate(
      application_id,
      {
        logsheet_id: logsheet._id,
        ...(logsheet.certificate_type || logsheet.certificate_standard ? {
          certificate_type: logsheet.certificate_type || logsheet.certificate_standard,
          suggested_certificate_type: logsheet.suggested_certificate_type || logsheet.certificate_type || logsheet.certificate_standard,
          scheme: logsheet.certificate_type || logsheet.certificate_standard
        } : {}),
        ...(logsheet.next_surveillance_due_date ? {
          next_surveillance_due_date: logsheet.next_surveillance_due_date
        } : {}),
        status: 'logsheet_created',
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: 'logsheet_created',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: 'Application submitted for Committee Review. Awaiting committee endorsement.'
          }
        }
      },
      { new: true }
    );
    if (app) emitApplicationUpdate(app, 'logsheet_created');

    // Send signatory email notifications
    const adminUrl = getAdminUrl();
    const emailResult = await sendSignatoryEmails({
      logsheet,
      applicationNumber: app?.application_number,
      adminUrl,
    });

    const emailNote = emailResult.sent > 0
      ? `Signature notifications sent to ${emailResult.sent} signatory address(es).`
      : 'No signatory email addresses configured (set LOGSHEET_SIGNATORY_EMAILS in .env to enable).';

    res.status(201).json({
      data: logsheet,
      message: 'Logsheet saved successfully',
      emailNote,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/application-logsheets (Admin only)
router.get('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const filter = {
      status: { $nin: ['Bin', 'bin', 'BIN'] }
    };
    if (req.query.initial_product_application_id) {
      filter.initial_product_application_id = req.query.initial_product_application_id;
    }
    if (req.query.application_id) {
      filter.application_id = req.query.application_id;
    }
    if (req.query.addon_application_id) {
      filter.addon_application_id = req.query.addon_application_id;
    }
    if (req.query.source_type) {
      filter.source_type = req.query.source_type;
    }
    if (req.query.client_id) {
      filter.client_id = req.query.client_id;
    }
    if (req.query.status) {
      if (req.query.status.includes(',')) {
        filter.status = { $in: req.query.status.split(',').map(s => s.trim()) };
      } else {
        filter.status = req.query.status;
      }
    }

    let queryExec = ApplicationLogsheet.find(filter)
      .select('-products_list -document_urls -audit_reports -nc_reports_files')
      .populate('application_id', 'application_number application_type type is_renewal is_surveillance status category suggested_certificate_type certificate_type certificate_standard site_name company_name establishment_name notes')
      .populate('addon_application_id', 'status')
      .populate('initial_product_application_id', 'status')
      .populate('client_id', 'full_name company_name email phone address')
      .populate('site_id', 'name address')
      .populate('created_by', 'full_name email role username')
      .sort({ created_at: -1, createdAt: -1 });

    if (req.query.limit) {
      const lim = parseInt(req.query.limit, 10);
      if (!isNaN(lim) && lim > 0) {
        queryExec = queryExec.limit(lim);
      }
    }

    const logsheets = await queryExec.lean();

    // Auto-sync logsheets where certificate has already been issued (exclude historical seed logsheets)
    const certIssuedLogs = logsheets.filter(l => !l.is_seed && l.application_id?.status === 'certificate_issued' && l.status !== 'Completed');
    if (certIssuedLogs.length > 0) {
      const idsToComplete = certIssuedLogs.map(l => l._id);
      ApplicationLogsheet.updateMany({ _id: { $in: idsToComplete } }, { $set: { status: 'Completed', updated_at: new Date() } }).exec().catch(() => { });
      certIssuedLogs.forEach(l => { l.status = 'Completed'; });
    }

    // Auto-sync initial product logsheets that mistakenly had Waiting For Certificate (exclude seed logsheets)
    const ipLogsToComplete = logsheets.filter(l => !l.is_seed && (l.source_type === 'initial_product_application' || l.initial_product_application_id || l.audit_type === 'Initial Product Evaluation') && l.status === 'Waiting For Certificate');
    if (ipLogsToComplete.length > 0) {
      const ipIdsToComplete = ipLogsToComplete.map(l => l._id);
      ApplicationLogsheet.updateMany({ _id: { $in: ipIdsToComplete } }, { $set: { status: 'Completed', updated_at: new Date() } }).exec().catch(() => { });
      ipLogsToComplete.forEach(l => { l.status = 'Completed'; });
    }

    // Ensure every logsheet has a guaranteed logsheet_number and direct_ref
    logsheets.forEach(l => {
      if (!l.logsheet_number) {
        l.logsheet_number = l.direct_ref || (l.legacy_id ? (String(l.legacy_id).toUpperCase().startsWith('LOG-') ? l.legacy_id : `LOG-${l.legacy_id}`) : `LOG-${String(l._id).slice(-6).toUpperCase()}`);
      }
      if (!l.direct_ref) {
        l.direct_ref = l.logsheet_number;
      }
    });

    res.json({ data: logsheets });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/application-logsheets/:id (Admin only)
router.get('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const logsheet = await ApplicationLogsheet.findById(req.params.id)
      .populate('application_id')
      .populate('addon_application_id')
      .populate('client_id', 'full_name company_name email phone address')
      .populate('site_id', 'name address')
      .populate('created_by', 'full_name email role username');
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });

    if (!logsheet.logsheet_number) {
      logsheet.logsheet_number = logsheet.direct_ref || (logsheet.legacy_id ? (String(logsheet.legacy_id).toUpperCase().startsWith('LOG-') ? logsheet.legacy_id : `LOG-${logsheet.legacy_id}`) : `LOG-${String(logsheet._id).slice(-6).toUpperCase()}`);
    }
    if (!logsheet.direct_ref) {
      logsheet.direct_ref = logsheet.logsheet_number;
    }

    res.json({ data: logsheet });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/application-logsheets/:id/documents (Admin only)
router.put('/:id/documents', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { document_urls, audit_reports, document_url } = req.body;
    const logsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });

    if (Array.isArray(document_urls)) {
      logsheet.document_urls = document_urls;
    }
    if (Array.isArray(audit_reports)) {
      logsheet.audit_reports = audit_reports;
    } else if (Array.isArray(document_urls)) {
      logsheet.audit_reports = document_urls;
    }
    if (document_url !== undefined) {
      logsheet.document_url = document_url;
    } else if (Array.isArray(document_urls) && document_urls.length > 0) {
      logsheet.document_url = document_urls[0].url;
    }

    logsheet.updated_at = new Date();
    await logsheet.save();

    res.json({ data: logsheet, message: 'Documents updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/application-logsheets/:id (Admin only)
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const logsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });

    const { _id, id, __v, createdAt, updatedAt, created_at, updated_at, ...updates } = req.body;
    delete updates.__v;
    delete updates._id;
    delete updates.id;
    delete updates.createdAt;
    delete updates.updatedAt;
    delete updates.created_at;
    delete updates.updated_at;

    const existingLogsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!existingLogsheet) return res.status(404).json({ error: 'Logsheet not found' });

    const shouldClearSigs = Boolean(
      (updates.clear_signatures === true || req.body.clear_signatures === true) &&
      !updates.is_redo &&
      !req.body.is_redo
    );
    delete updates.clear_signatures;
    delete updates.is_redo;

    if (shouldClearSigs) {
      updates.mufti_signature = null;
      updates.mufti_sign_name = null;
      updates.mufti_sign_date = null;
      updates.ceo_signature = null;
      updates.ceo_sign_name = null;
      updates.ceo_sign_date = null;
      updates.manager_signature = null;
      updates.manager_sign_name = null;
      updates.manager_sign_date = null;
      updates.mufti2_signature = null;
      updates.mufti2_sign_name = null;
      updates.mufti2_sign_date = null;
      updates.status = 'Waiting for Signature';
    } else {
      // Preserve existing signed signatures when redoing/updating logsheet
      if (existingLogsheet.mufti_signature) {
        updates.mufti_signature = existingLogsheet.mufti_signature;
        updates.mufti_sign_name = existingLogsheet.mufti_sign_name;
        updates.mufti_sign_date = existingLogsheet.mufti_sign_date;
      }
      if (existingLogsheet.ceo_signature) {
        updates.ceo_signature = existingLogsheet.ceo_signature;
        updates.ceo_sign_name = existingLogsheet.ceo_sign_name;
        updates.ceo_sign_date = existingLogsheet.ceo_sign_date;
      }
      if (existingLogsheet.manager_signature) {
        updates.manager_signature = existingLogsheet.manager_signature;
        updates.manager_sign_name = existingLogsheet.manager_sign_name;
        updates.manager_sign_date = existingLogsheet.manager_sign_date;
      }
      if (existingLogsheet.mufti2_signature) {
        updates.mufti2_signature = existingLogsheet.mufti2_signature;
        updates.mufti2_sign_name = existingLogsheet.mufti2_sign_name;
        updates.mufti2_sign_date = existingLogsheet.mufti2_sign_date;
      }
      if (existingLogsheet.status && existingLogsheet.status !== 'Waiting for Signature') {
        updates.status = existingLogsheet.status;
      }
    }
    updates.updated_at = new Date();

    const updatedLogsheet = await ApplicationLogsheet.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: false }
    );

    res.json({ data: updatedLogsheet, message: 'Logsheet updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const countLogsheetSignatures = (logsheet) => {
  let count = 0;
  if (logsheet.mufti_signature) count++;
  if (logsheet.ceo_signature) count++;
  if (logsheet.manager_signature) count++;
  if (logsheet.mufti2_signature) count++;
  return count;
};

// PUT /api/application-logsheets/:id/status (Admin only)
router.put('/:id/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const logsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });

    const { status, force, certificate_type, suggested_certificate_type } = req.body;
    const certType = certificate_type || suggested_certificate_type || logsheet.suggested_certificate_type || logsheet.certificate_type || logsheet.certificate_standard || '';

    if ((status === 'Signed' || status === 'Completed' || status === 'Waiting For Certificate') && !force) {
      const sigCount = countLogsheetSignatures(logsheet);
      if (sigCount < 4) {
        return res.status(400).json({ error: `All 4 committee roles must be signed before marking logsheet as done (currently ${sigCount}/4 signed).` });
      }
    }

    logsheet.status = status;
    if (certType) {
      logsheet.certificate_standard = certType;
      logsheet.certificate_type = certType;
      logsheet.suggested_certificate_type = certType;
    }
    logsheet.updated_at = new Date();
    await logsheet.save();

    const isKfcLogsheet = logsheet.is_kfc || logsheet.source_type === 'kfc' || logsheet.logsheet_type === 'kfc';
    if (isKfcLogsheet) {
      if (Array.isArray(logsheet.kfc_request_ids) && logsheet.kfc_request_ids.length > 0) {
        await syncKfcRequests({
          requestIds: logsheet.kfc_request_ids,
          logsheetId: String(logsheet._id),
          logsheetRef: getLogsheetEffectiveRef(logsheet),
          logsheetStatus: logsheet.status,
          approvedProducts: logsheet.products_list || []
        });
      }
      return res.json({ data: logsheet, message: '🍗 KFC Logsheet approved successfully! Workflow completed and moved to Manage Logsheet.' });
    }

    if ((status === 'Signed' || status === 'Waiting For Certificate' || status === 'Completed') && logsheet.application_id) {
      const appId = logsheet.application_id._id || logsheet.application_id;
      const sigCount = countLogsheetSignatures(logsheet);

      const app = await Application.findById(appId);
      if (app) {
        const isRenewal = app.application_type === 'renewal';
        const hasLogsheetCreated = app.statusHistory?.some(h => h.status === 'logsheet_created');
        const newHistory = [];
        if (!hasLogsheetCreated) {
          newHistory.push({
            status: 'logsheet_created',
            changedAt: new Date(Date.now() - 2000),
            changedBy: req.user._id,
            note: 'Submitted for technical & shariah committee review.'
          });
        }
        newHistory.push({
          status: 'logsheet_signed',
          changedAt: new Date(Date.now() - 1000),
          changedBy: req.user._id,
          note: `Committee review completed and endorsed with ${sigCount}/4 signatures.`
        });

        const certTypeNote = certificate_type ? ` [Scheme: ${certificate_type}]` : '';

        if (isRenewal) {
          newHistory.push({
            status: 'application_successful',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: `Renewal review completed and verified${certTypeNote}. Application Successful — ready for Renewal Invoice.`
          });
          app.status = 'application_successful';
        } else if (app.application_type === 'surveillance') {
          newHistory.push({
            status: 'application_successful',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: `Surveillance review completed and verified${certTypeNote}. Application Successful — ready for Surveillance Invoice.`
          });
          app.status = 'application_successful';
        } else {
          newHistory.push({
            status: 'application_successful',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: `Application Successful — committee review completed${certTypeNote}. Proceeding to Certification Agreement.`
          });
          app.status = 'application_successful';
        }

        if (certType) {
          app.certificate_type = certType;
          app.suggested_certificate_type = certType;
          app.scheme = certType;
        }

        if (req.body.next_surveillance_due_date) {
          const parsedDueDate = new Date(req.body.next_surveillance_due_date);
          if (!isNaN(parsedDueDate.getTime())) {
            const adminName = req.body.admin_name || req.user.full_name || req.user.username || 'Admin';
            app.next_surveillance_due_date = parsedDueDate;
            app.surveillance_scheduled_by = adminName;

            const rawComp = req.body.company_name;
            const siteName = req.body.site_name || logsheet.site_name || app.site_name || app.establishment_name || 'Main Facility';
            const isSiteColliding = (str) => {
              if (!str) return true;
              const s = String(str).trim().toLowerCase();
              return s === String(siteName).trim().toLowerCase() ||
                s === String(app.establishment_name || '').trim().toLowerCase() ||
                s === String(app.site_name || '').trim().toLowerCase();
            };

            let compName = rawComp;
            if (!compName || isSiteColliding(compName)) {
              try {
                const User = mongoose.model('User');
                const cUser = await User.findById(app.client_id).select('company_name full_name').lean();
                if (cUser?.company_name) compName = cUser.company_name;
                else if (cUser?.full_name) compName = cUser.full_name;
              } catch (e) { }
            }
            if (!compName || isSiteColliding(compName)) {
              compName = logsheet.company_name || app.company_name || 'Manufacturing Client';
            }

            await SurveillanceSchedule.findOneAndUpdate(
              { application_id: app._id },
              {
                $set: {
                  application_id: app._id,
                  client_id: app.client_id,
                  company_name: compName,
                  site_id: app.site_id || '',
                  site_name: siteName,
                  application_number: app.application_number,
                  application_type: app.application_type || 'new',
                  category: app.category || 'UAE/GSO Approved Halal Certification For Exporters To UAE',
                  next_surveillance_due_date: parsedDueDate,
                  admin_id: req.user?._id || req.user?.id || null,
                  admin_name: adminName,
                  notes: req.body.notes || '',
                  updated_at: new Date()
                },
                $setOnInsert: { created_at: new Date(), status: 'scheduled' }
              },
              { upsert: true, new: true }
            );
          }
        }

        app.updated_at = new Date();
        app.statusHistory.push(...newHistory);
        await app.save();
        emitApplicationUpdate(app, app.status);
      }
    }

    res.json({ data: logsheet, message: 'Logsheet status updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/application-logsheets/:id/sign
// Requires: Signature Privilege (can_sign_logsheet) OR Superadmin
router.put('/:id/sign', authenticateToken, requireAdmin, async (req, res) => {
  // Enforce Signature Privilege — only superadmin or staff with can_sign_logsheet may digitally sign
  if (!req.body.sendWithoutSignature) {
    const signerRoles = Array.isArray(req.user?.roles) && req.user.roles.length > 0
      ? req.user.roles
      : (req.user?.role ? [req.user.role] : []);
    const signerIsSuperAdmin = signerRoles.includes('superadmin') || req.user?.role === 'superadmin';
    const signerHasSignaturePrivilege = signerIsSuperAdmin || Boolean(req.user?.can_sign_logsheet);

    if (!signerHasSignaturePrivilege) {
      return res.status(403).json({
        error: 'Access denied. You do not have the Signature Privilege required to sign logsheets. Please contact a Superadmin to grant you this privilege.'
      });
    }
  }

  try {
    const { role, signature_url, signature_name, comment, sendWithoutSignature, finalizeSignOff, certificate_type, suggested_certificate_type } = req.body;
    const logsheet = await ApplicationLogsheet.findById(req.params.id)
      .populate('application_id', 'application_number');
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });
    const certType = certificate_type || suggested_certificate_type || logsheet.suggested_certificate_type || logsheet.certificate_type || logsheet.certificate_standard || '';

    if (finalizeSignOff) {
      const sigCount = countLogsheetSignatures(logsheet);
      const isKfcLogsheet = logsheet.is_kfc || logsheet.source_type === 'kfc' || logsheet.logsheet_type === 'kfc' || req.body.is_kfc;

      if (isKfcLogsheet) {
        if (sigCount < 4) {
          return res.status(400).json({ error: `All 4 committee roles must be signed before approving the KFC Logsheet (currently ${sigCount}/4 signed).` });
        }
        logsheet.status = 'Completed';
        logsheet.updated_at = new Date();
        await logsheet.save();
        if (Array.isArray(logsheet.kfc_request_ids) && logsheet.kfc_request_ids.length > 0) {
          await syncKfcRequests({
            requestIds: logsheet.kfc_request_ids,
            logsheetId: String(logsheet._id),
            logsheetRef: getLogsheetEffectiveRef(logsheet),
            logsheetStatus: 'Completed',
            approvedProducts: logsheet.products_list || []
          });
        }
        return res.json({
          data: logsheet,
          message: '🍗 KFC Logsheet approved successfully! Workflow completed and moved to Manage Logsheet.'
        });
      }

      if (sigCount < 3) {
        return res.status(400).json({ error: `Cannot finalize logsheet without at least 3 committee signatures (currently ${sigCount}/4 signed).` });
      }

      const isInitialProductLogsheet = logsheet.source_type === 'initial_product_application' || Boolean(logsheet.initial_product_application_id) || logsheet.audit_type === 'Initial Product Evaluation';
      const isDirectLogsheet = logsheet.source_type === 'direct';
      logsheet.status = isInitialProductLogsheet ? 'Completed' : (isDirectLogsheet ? 'Waiting For Certificate' : 'Signed');
      if (certType) {
        logsheet.certificate_standard = certType;
        logsheet.certificate_type = certType;
        logsheet.suggested_certificate_type = certType;
      }
      await logsheet.save();

      const { approved_products } = req.body;

      // Handle add-on application logsheets separately
      const addonAppId = logsheet.addon_application_id || (logsheet.source_type === 'addon_application' ? logsheet.application_id : null);
      if (addonAppId) {
        if (!userHasRole(req.user, 'food_tech', 'food_tech_manager', 'admin', 'superadmin')) {
          return res.status(403).json({
            error: 'Access denied. Food Tech Manager or Admin role required.'
          });
        }

        try {
          const { default: AddOnApplication } = await import('../models/AddOnApplication.js');
          const { default: Product } = await import('../models/Product.js');
          const addonApp = await AddOnApplication.findById(addonAppId);
          if (addonApp) {
            // For remove_product, change_ingredients, or change_supplier applications, do not auto-advance or mutate products here;
            // they are handled by their dedicated endpoints (/remove-products and /accept-ingredients)
            const isRemoveOrChange = ['remove_product', 'change_ingredients', 'change_supplier'].includes(addonApp.action_type || addonApp.addon_type);
            if (!isRemoveOrChange) {
              const approvedList = Array.isArray(approved_products) && approved_products.length > 0
                ? approved_products
                : addonApp.products || [];

              addonApp.status = 'product_form_approved';
              addonApp.statusHistory.push({
                status: 'product_form_approved',
                changedAt: new Date(),
                changedBy: req.user._id,
                note: `Committee signatures verified (${sigCount}/4). ${approvedList.length} product(s) approved.`
              });
              addonApp.status = 'ready_for_certificate';
              addonApp.statusHistory.push({
                status: 'ready_for_certificate',
                changedAt: new Date(),
                changedBy: req.user._id,
                note: 'Ready for Certificate — product approval complete.'
              });
              await addonApp.save();

              // Sync approved products to Product collection for client dashboard visibility
              const clientId = addonApp.client_id?._id || addonApp.client_id;
              const siteId = addonApp.site_id?._id || addonApp.site_id;
              const certId = addonApp.certificate_id?._id || addonApp.certificate_id;

              for (const prod of approvedList) {
                const pName = prod.new_name || prod.name;
                const pCode = prod.new_code || prod.code || '';
                const pType = prod.type || 'Add product';
                if (pType === 'Add product' || pType === 'Change name/code') {
                  const pQuery = { client_id: clientId, name: pName };
                  if (pCode) pQuery.code = pCode;
                  if (siteId) pQuery.site_id = siteId;

                  await Product.findOneAndUpdate(
                    pQuery,
                    {
                      client_id: clientId,
                      name: pName,
                      code: pCode,
                      site_id: siteId,
                      certificate_id: certId ? String(certId) : undefined,
                      status: 'approved',
                      category: addonApp.category || 'Halal Certified',
                      updated_at: new Date()
                    },
                    { upsert: true, new: true }
                  );
                }
              }

              try {
                const { getIO } = await import('../lib/socket.js');
                const io = getIO();
                if (io) {
                  io.emit('addon_updated', { addOnId: addonApp._id, status: 'ready_for_certificate' });
                  io.emit('product_updated', { client_id: clientId });
                }
              } catch (sockErr) { }
            }
          }
        } catch (addonErr) {
          console.error('[Logsheet] Failed to update add-on application after sign-off:', addonErr.message);
        }
      }

      // Handle initial product application logsheets
      const initialProductAppId = logsheet.initial_product_application_id || (logsheet.source_type === 'initial_product_application' ? logsheet.application_id : null);
      if (initialProductAppId) {
        try {
          const { default: InitialProductApplication } = await import('../models/InitialProductApplication.js');
          const { default: Product } = await import('../models/Product.js');
          const initialApp = await InitialProductApplication.findById(initialProductAppId);
          if (initialApp) {
            initialApp.status = 'initial_product_approved';
            initialApp.statusHistory.push({
              status: 'initial_product_approved',
              changedAt: new Date(),
              changedBy: req.user._id,
              note: `Committee signatures verified (${sigCount}/4). 1 product(s) approved.`
            });
            await initialApp.save();

            const clientId = initialApp.client_id?._id || initialApp.client_id;
            const siteId = initialApp.site_id?._id || initialApp.site_id;
            const prodName = initialApp.product?.name;

            if (prodName) {
              await Product.findOneAndUpdate(
                { client_id: clientId, name: prodName },
                {
                  client_id: clientId,
                  name: prodName,
                  code: initialApp.product?.code || '',
                  barcode: initialApp.product?.code || '',
                  site_id: siteId,
                  status: 'approved',
                  category: initialApp.product?.category || 'Initial Product',
                  is_initial: true,
                  updated_at: new Date()
                },
                { upsert: true, new: true }
              );
            }

            // Unlock main application audit stage
            if (initialApp.application_id) {
              try {
                const parentAppId = initialApp.application_id._id || initialApp.application_id;
                const parentApp = await Application.findById(parentAppId);
                if (parentApp) {
                  const auditEligibleStatuses = ['dates_proposed', 'dates_rejected', 'dates_accepted', 'date_finalized', 'audit_assigned', 'audit_successful', 'audit_completed'];
                  if (!auditEligibleStatuses.includes(parentApp.status)) {
                    parentApp.status = 'initial_product_approved';
                  }
                  parentApp.statusHistory.push({
                    status: parentApp.status,
                    changedAt: new Date(),
                    changedBy: req.user._id,
                    note: `Initial Product "${prodName || 'Product'}" approved by Committee. Facility audit scheduling is now ready.`
                  });
                  await parentApp.save();
                  emitApplicationUpdate(parentApp, parentApp.status);

                  // Email notification to Audit Managers
                  try {
                    const recipients = await Admin.find({
                      $or: [
                        { role: { $in: ['audit_manager', 'superadmin'] } },
                        { roles: { $in: ['audit_manager', 'superadmin'] } }
                      ],
                      is_active: { $ne: false }
                    });
                    const adminBaseUrl = getAdminUrl();
                    for (const mgr of recipients) {
                      if (mgr.email) {
                        await sendEmail({
                          to: mgr.email.trim(),
                          subject: `📋 Ready for Audit: Application ${parentApp.application_number} (${parentApp.site_name || parentApp.establishment_name || 'Client Site'})`,
                          html: `
                            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:32px;background:#f9fafb;border-radius:12px">
                              <div style="background:linear-gradient(135deg,#059669,#047857);border-radius:8px 8px 0 0;padding:24px;color:white">
                                <h2 style="margin:0;font-size:20px;font-weight:800">Halal Food Authority</h2>
                                <p style="margin:6px 0 0;font-size:13px;opacity:0.9">Audit Department &bull; Action Required</p>
                              </div>
                              <div style="padding:28px 24px;background:white;border-radius:0 0 8px 8px;border:1px solid #e2e8f0">
                                <p style="margin-top:0;font-size:14px;color:#334155">Dear ${mgr.full_name || 'Audit Manager'},</p>
                                <p style="font-size:14px;color:#334155;line-height:1.6">
                                  The Initial Product (<strong>${prodName || 'Initial Product'}</strong>) for application <strong>${parentApp.application_number}</strong> has been officially approved by the Committee.
                                </p>
                                <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:10px;padding:16px 18px;margin:20px 0">
                                  <div style="font-size:12px;font-weight:800;text-transform:uppercase;color:#166534;margin-bottom:8px">Application Summary</div>
                                  <div style="font-size:13px;color:#1e293b;line-height:1.7">
                                    <strong>Reference:</strong> ${parentApp.application_number}<br/>
                                    <strong>Company:</strong> ${parentApp.establishment_name || 'Client'}<br/>
                                    <strong>Site:</strong> ${parentApp.site_name || parentApp.establishment_address || 'Main Site'}<br/>
                                    <strong>Scheme / Category:</strong> ${parentApp.category || 'Halal Certification'}<br/>
                                    <strong>Status:</strong> Initial Product Approved &bull; Ready for Facility Audit
                                  </div>
                                </div>
                                <p style="font-size:14px;color:#334155;line-height:1.6">
                                  This application is now ready for audit date proposals, audit scheduling, and auditor assignment.
                                </p>
                                <div style="margin:24px 0;text-align:center">
                                  <a href="${adminBaseUrl}/applications/${parentApp._id}/processing" style="background:#059669;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;display:inline-block">
                                    Schedule Facility Audit &rarr;
                                  </a>
                                </div>
                                <p style="font-size:12px;color:#94a3b8;margin-top:24px;border-top:1px solid #f1f5f9;padding-top:16px">
                                  This is an automated notification from HFA Compliance Management.
                                </p>
                              </div>
                            </div>
                          `
                        });
                      }
                      await createNotification(
                        mgr._id,
                        'Application Ready for Audit 📋',
                        `Initial Product approved for ${parentApp.application_number} (${parentApp.site_name || parentApp.establishment_name || 'Site'}). Ready for audit scheduling.`,
                        'info',
                        `/applications/${parentApp._id}/processing`
                      );
                    }
                  } catch (mgrErr) {
                    console.error('[Logsheet] Failed to notify audit managers:', mgrErr.message);
                  }
                }
              } catch (pErr) {
                console.error('[Logsheet] Error updating parent application:', pErr.message);
              }
            }

            try {
              const { getIO } = await import('../lib/socket.js');
              const io = getIO();
              if (io) {
                io.emit('initial_product_updated', { id: initialApp._id, status: 'initial_product_approved' });
                io.emit('product_updated', { client_id: clientId });
              }
            } catch (sockErr) { }
          }
        } catch (initErr) {
          console.error('[Logsheet] Failed to update initial product application after sign-off:', initErr.message);
        }
      }

      // Update the linked main application to canonical milestone after logsheet sign-off
      if (!addonAppId && !initialProductAppId && logsheet.application_id) {
        const appId = logsheet.application_id._id || logsheet.application_id;
        const currentApp = await Application.findById(appId);
        const isRenewal = currentApp?.application_type === 'renewal';
        const isSurveillance = currentApp?.application_type === 'surveillance';

        if (finalizeSignOff) {
          const targetStatus = 'application_successful';

          const newHistoryEntries = [];
          if (!currentApp.statusHistory?.some(h => h.status === 'logsheet_signed')) {
            newHistoryEntries.push({
              status: 'logsheet_signed',
              changedAt: new Date(Date.now() - 1000),
              changedBy: req.user._id,
              note: `Committee review completed and endorsed with ${sigCount}/4 signatures. Products approved.`
            });
          }

          if (isSurveillance) {
            newHistoryEntries.push({
              status: 'application_successful',
              changedAt: new Date(),
              changedBy: req.user._id,
              note: 'Surveillance review endorsed & completed. Application Successful — ready for Surveillance Invoice.'
            });
          } else if (isRenewal) {
            newHistoryEntries.push({
              status: 'application_successful',
              changedAt: new Date(),
              changedBy: req.user._id,
              note: 'Renewal review endorsed & completed. Application Successful — ready for Renewal Invoice.'
            });
          } else {
            newHistoryEntries.push({
              status: 'application_successful',
              changedAt: new Date(),
              changedBy: req.user._id,
              note: 'Application Successful — committee review endorsed. Proceeding to certification agreement.'
            });
          }

          const updateFields = {
            status: targetStatus,
            updated_at: new Date(),
            $push: {
              statusHistory: newHistoryEntries
            }
          };

          if (certType) {
            updateFields.certificate_type = certType;
            updateFields.suggested_certificate_type = certType;
            updateFields.scheme = certType;
          }

          if (req.body.next_surveillance_due_date) {
            const parsedDueDate = new Date(req.body.next_surveillance_due_date);
            if (!isNaN(parsedDueDate.getTime())) {
              const adminName = req.body.admin_name || req.user.full_name || req.user.username || 'Admin';
              updateFields.next_surveillance_due_date = parsedDueDate;
              updateFields.surveillance_scheduled_by = adminName;

              const rawComp = req.body.company_name;
              const siteName = req.body.site_name || logsheet.site_name || currentApp.site_name || currentApp.establishment_name || 'Main Facility';
              const isSiteColliding = (str) => {
                if (!str) return true;
                const s = String(str).trim().toLowerCase();
                return s === String(siteName).trim().toLowerCase() ||
                  s === String(currentApp.establishment_name || '').trim().toLowerCase() ||
                  s === String(currentApp.site_name || '').trim().toLowerCase();
              };

              let compName = rawComp;
              if (!compName || isSiteColliding(compName)) {
                try {
                  const User = mongoose.model('User');
                  const cUser = await User.findById(currentApp.client_id).select('company_name full_name').lean();
                  if (cUser?.company_name) compName = cUser.company_name;
                  else if (cUser?.full_name) compName = cUser.full_name;
                } catch (e) { }
              }
              if (!compName || isSiteColliding(compName)) {
                compName = logsheet.company_name || currentApp.company_name || 'Manufacturing Client';
              }

              await SurveillanceSchedule.findOneAndUpdate(
                { application_id: currentApp._id },
                {
                  $set: {
                    application_id: currentApp._id,
                    client_id: currentApp.client_id,
                    company_name: compName,
                    site_id: currentApp.site_id || '',
                    site_name: siteName,
                    application_number: currentApp.application_number,
                    application_type: currentApp.application_type || 'new',
                    category: currentApp.category || 'UAE/GSO Approved Halal Certification For Exporters To UAE',
                    next_surveillance_due_date: parsedDueDate,
                    admin_id: req.user?._id || req.user?.id || null,
                    admin_name: adminName,
                    notes: req.body.notes || '',
                    updated_at: new Date()
                  },
                  $setOnInsert: { created_at: new Date(), status: 'scheduled' }
                },
                { upsert: true, new: true }
              );
            }
          }

          const app = await Application.findByIdAndUpdate(
            appId,
            updateFields,
            { new: true }
          );
          if (app) emitApplicationUpdate(app, targetStatus);
        } else {
          // Logsheet signed by a signatory, but Application Successful button hasn't been clicked yet
          const preLogsheetStatuses = ['logsheet_created', 'nc_closed', 'audit_completed', 'audit_successful'];
          if (preLogsheetStatuses.includes(currentApp.status)) {
            const hasLogsheetSigned = currentApp.statusHistory?.some(h => h.status === 'logsheet_signed');
            const updateDoc = {
              status: 'logsheet_signed',
              updated_at: new Date()
            };
            if (!hasLogsheetSigned) {
              updateDoc.$push = {
                statusHistory: {
                  status: 'logsheet_signed',
                  changedAt: new Date(),
                  changedBy: req.user._id,
                  note: `Committee review completed and endorsed with ${sigCount}/4 signatures. Awaiting Application Successful confirmation.`
                }
              };
            }
            const app = await Application.findByIdAndUpdate(appId, updateDoc, { new: true });
            if (app) emitApplicationUpdate(app, 'logsheet_signed');
          }
        }

        // Sync approved products to Product collection
        if (Array.isArray(approved_products) && approved_products.length > 0 && currentApp) {
          try {
            const { default: Product } = await import('../models/Product.js');
            const clientId = currentApp.client_id?._id || currentApp.client_id;
            const siteId = currentApp.site_id?._id || currentApp.site_id;
            for (const prod of approved_products) {
              const pName = prod.name || prod.product_name;
              if (pName) {
                const pCode = prod.code || '';
                const pQuery = { client_id: clientId, name: pName };
                if (pCode) pQuery.code = pCode;
                if (siteId) pQuery.site_id = siteId;

                await Product.findOneAndUpdate(
                  pQuery,
                  {
                    client_id: clientId,
                    name: pName,
                    code: pCode,
                    category: prod.category || currentApp.category || 'Halal Certified',
                    site_id: siteId,
                    status: 'approved',
                    updated_at: new Date()
                  },
                  { upsert: true, new: true }
                );
              }
            }
          } catch (pErr) {
            console.error('Failed to sync main app products:', pErr.message);
          }
        }
      }

      // Handle direct logsheet product sync if applicable
      if (logsheet.source_type === 'direct' && logsheet.client_id) {
        try {
          const { default: Product } = await import('../models/Product.js');
          const clientId = logsheet.client_id?._id || logsheet.client_id;
          const siteId = logsheet.site_id?._id || logsheet.site_id;
          const prodsToSync = Array.isArray(approved_products) && approved_products.length > 0
            ? approved_products
            : (Array.isArray(logsheet.products_list) ? logsheet.products_list : []);

          for (const prod of prodsToSync) {
            const pName = prod.name || prod.product_name;
            if (pName) {
              const pCode = prod.code || '';
              const pQuery = { client_id: clientId, name: pName };
              if (pCode) pQuery.code = pCode;
              if (siteId) pQuery.site_id = siteId;

              await Product.findOneAndUpdate(
                pQuery,
                {
                  client_id: clientId,
                  name: pName,
                  code: pCode,
                  category: prod.category || logsheet.product_category || 'Halal Certified',
                  site_id: siteId,
                  status: 'approved',
                  updated_at: new Date()
                },
                { upsert: true, new: true }
              );
            }
          }
        } catch (dirSyncErr) {
          console.error('[Logsheet] Failed to sync direct logsheet products:', dirSyncErr.message);
        }
      }

      return res.json({ data: logsheet, message: 'Products approved and logsheet marked as done!' });
    }

    if (sendWithoutSignature) {
      if (comment) logsheet.comment = comment;
      await logsheet.save();
      return res.json({ data: logsheet, message: 'Logsheet sent to review without signature' });
    }

    if (!role) return res.status(400).json({ error: 'Role is required for signature' });

    if (Array.isArray(role) && role.length > 1) {
      return res.status(400).json({ error: 'Please sign logsheet roles one by one. Bulk signing is not permitted.' });
    }

    const singleRole = Array.isArray(role) ? role[0] : role;
    const roleLower = (singleRole || '').toLowerCase();

    // Restrict Mufti from signing for CEO or Manager (Technical Auditor)
    const userRoleLower = (req.user.role || '').toLowerCase();
    const userUsernameLower = (req.user.username || '').toLowerCase();
    const userFullNameLower = (req.user.full_name || '').toLowerCase();
    const isMuftiSigner = userRoleLower === 'mufti' || userRoleLower === 'shariah' || userUsernameLower.includes('mufti') || userFullNameLower.includes('mufti');

    if (isMuftiSigner && (roleLower === 'ceo' || roleLower === 'manager')) {
      return res.status(403).json({ error: 'Mufti / Shariah Scholar signatories are not permitted to sign for CEO or Technical Auditor / Manager roles.' });
    }

    const signerFullName = req.user.full_name || signature_name || req.user.username || 'Authorized Signatory';

    if (roleLower === 'mufti') {
      if (logsheet.mufti_signature) return res.status(400).json({ error: 'Mufti role has already been signed.' });
      logsheet.mufti_signature = signature_url;
      logsheet.mufti_sign_name = signerFullName;
      logsheet.mufti_sign_date = new Date();
    } else if (roleLower === 'ceo') {
      if (logsheet.ceo_signature) return res.status(400).json({ error: 'CEO role has already been signed.' });
      logsheet.ceo_signature = signature_url;
      logsheet.ceo_sign_name = signerFullName;
      logsheet.ceo_sign_date = new Date();
    } else if (roleLower === 'manager') {
      if (logsheet.manager_signature) return res.status(400).json({ error: 'Manager role has already been signed.' });
      logsheet.manager_signature = signature_url;
      logsheet.manager_sign_name = signerFullName;
      logsheet.manager_sign_date = new Date();
    } else if (roleLower === 'mufti2') {
      if (logsheet.mufti2_signature) return res.status(400).json({ error: 'Mufti 2 role has already been signed.' });
      logsheet.mufti2_signature = signature_url;
      logsheet.mufti2_sign_name = signerFullName;
      logsheet.mufti2_sign_date = new Date();
    } else {
      return res.status(400).json({ error: `Invalid role selected: ${singleRole}` });
    }

    if (comment && String(comment).trim()) {
      const trimmedComment = String(comment).trim();
      if (!logsheet.comment) {
        logsheet.comment = trimmedComment;
      } else if (!logsheet.comment.includes(trimmedComment)) {
        logsheet.comment = `${logsheet.comment}\n[${signerFullName}]: ${trimmedComment}`;
      }
    }

    // Keep state in "Waiting for Signature" to allow further role sign-offs one-by-one
    await logsheet.save();

    res.json({ data: logsheet, message: `Successfully signed as ${singleRole}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/application-logsheets/:id/resend-emails (Admin only)
// Re-sends signatory notification emails for a specific logsheet.
router.post('/:id/resend-emails', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const logsheet = await ApplicationLogsheet.findById(req.params.id)
      .populate('application_id', 'application_number');
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });

    const applicationNumber = logsheet.application_id?.application_number;
    const adminUrl = getAdminUrl();

    let customEmails = [];
    if (req.body.emails) {
      if (Array.isArray(req.body.emails)) {
        customEmails = req.body.emails.map(e => String(e).trim()).filter(Boolean);
      } else if (typeof req.body.emails === 'string') {
        customEmails = req.body.emails.split(/[,;\n]+/).map(e => e.trim()).filter(Boolean);
      }
    } else if (req.body.email) {
      customEmails = [String(req.body.email).trim()].filter(Boolean);
    }

    const emailResult = await sendSignatoryEmails({
      logsheet,
      applicationNumber,
      adminUrl,
      customEmails: customEmails.length > 0 ? customEmails : undefined,
      customMessage: req.body.message || req.body.custom_message
    });

    if (emailResult.sent === 0 && emailResult.failed === 0) {
      return res.status(400).json({
        error: 'No recipient email addresses provided or configured.'
      });
    }

    const recipientDesc = customEmails.length > 0 ? ` to ${customEmails.join(', ')}` : '';
    res.json({
      message: `Emails sent successfully${recipientDesc} (${emailResult.sent} sent${emailResult.failed > 0 ? `, ${emailResult.failed} failed` : ''})`,
      sent: emailResult.sent,
      failed: emailResult.failed,
      recipients: customEmails.length > 0 ? customEmails : undefined
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/application-logsheets/:id/mark-done — Mark a logsheet as Done (requires Done privilege)
router.put('/:id/mark-done', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    const hasDonePrivilege = isSuperAdmin || Boolean(req.user.can_mark_done);
    if (!hasDonePrivilege) {
      return res.status(403).json({ error: 'You do not have the Done Privilege required to mark items as done.' });
    }

    let logsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!logsheet) {
      const extLogsheet = await ExtensionLogsheet.findById(req.params.id);
      if (extLogsheet) {
        if (!extLogsheet.previous_status || extLogsheet.previous_status === 'Done' || extLogsheet.previous_status === 'done') {
          extLogsheet.previous_status = extLogsheet.status || 'Waiting for Signature';
        }
        extLogsheet.status = 'Done';
        extLogsheet.marked_done_at = new Date();
        extLogsheet.marked_done_by = req.user._id;
        await extLogsheet.save();
        return res.json({ data: extLogsheet, message: 'Extension logsheet marked as Done successfully' });
      }
      return res.status(404).json({ error: 'Logsheet not found' });
    }

    if (!logsheet.previous_status || logsheet.previous_status === 'Done' || logsheet.previous_status === 'done') {
      logsheet.previous_status = logsheet.status || 'Waiting for Signature';
    }
    logsheet.status = 'Done';
    logsheet.marked_done_at = new Date();
    logsheet.marked_done_by = req.user._id;
    await logsheet.save();

    res.json({ data: logsheet, message: 'Logsheet marked as Done successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/application-logsheets/:id/restore — Restore a logsheet from Done status (requires Done privilege)
router.put('/:id/restore', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const isSuperAdmin = req.user.role === 'superadmin' || (Array.isArray(req.user.roles) && req.user.roles.includes('superadmin'));
    const hasDonePrivilege = isSuperAdmin || Boolean(req.user.can_mark_done);
    if (!hasDonePrivilege) {
      return res.status(403).json({ error: 'You do not have the Done Privilege required to restore items.' });
    }

    const { targetStatus: customTargetStatus } = req.body || {};

    let logsheet = await ApplicationLogsheet.findById(req.params.id);
    if (!logsheet) {
      const extLogsheet = await ExtensionLogsheet.findById(req.params.id);
      if (extLogsheet) {
        let targetStatus = customTargetStatus && customTargetStatus !== 'Done' && customTargetStatus !== 'done'
          ? customTargetStatus
          : extLogsheet.previous_status;

        if (!targetStatus || targetStatus === 'Done' || targetStatus === 'done') {
          const is30Days = extLogsheet.extension_duration_type === '30_days' || Number(extLogsheet.extension_days) <= 30;
          const isSigned = is30Days
            ? Boolean(extLogsheet.single_signature)
            : Boolean(extLogsheet.mufti_signature && extLogsheet.ceo_signature && extLogsheet.manager_signature && extLogsheet.mufti2_signature);
          targetStatus = isSigned ? 'Signed' : 'Waiting for Signature';
        }
        extLogsheet.status = targetStatus;
        extLogsheet.restored_at = new Date();
        extLogsheet.restored_by = req.user._id;
        await extLogsheet.save();
        return res.json({ data: extLogsheet, message: `Extension logsheet restored to "${targetStatus}" successfully` });
      }
      return res.status(404).json({ error: 'Logsheet not found' });
    }

    let targetStatus = customTargetStatus && customTargetStatus !== 'Done' && customTargetStatus !== 'done'
      ? customTargetStatus
      : logsheet.previous_status;

    if (!targetStatus || targetStatus === 'Done' || targetStatus === 'done') {
      const sigCount = countLogsheetSignatures(logsheet);
      if (sigCount >= 3) {
        targetStatus = 'Waiting For Certificate';
      } else {
        targetStatus = 'Waiting for Signature';
      }
    }

    logsheet.status = targetStatus;
    logsheet.restored_at = new Date();
    logsheet.restored_by = req.user._id;
    await logsheet.save();

    res.json({ data: logsheet, message: `Logsheet restored to "${targetStatus}" successfully` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/application-logsheets/:id (Admin only)
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const logsheet = await ApplicationLogsheet.findByIdAndDelete(req.params.id);
    if (!logsheet) return res.status(404).json({ error: 'Logsheet not found' });
    res.json({ message: 'Logsheet deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
