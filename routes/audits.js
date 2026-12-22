import express from 'express';
import Audit from '../models/Audit.js';
import Application from '../models/Application.js';
import InitialProductApplication from '../models/InitialProductApplication.js';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import { authenticateToken, requireAdmin, requireAuditManager, requireAuditorOrManager, isStaffUser } from '../middleware/auth.js';
import { createNotification } from '../lib/notifications.js';
import { uploadToS3 } from '../lib/s3.js';
import multer from 'multer';
import mongoose from 'mongoose';
import { emitApplicationUpdate } from '../lib/socket.js';
import { getClientUrl, getAdminUrl } from '../lib/urls.js';
import { getSuperadminEmails, sendEmail, emailFrom } from '../lib/mailer.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });
const clientPortalUrl = getClientUrl();

export function isAuditConcluded(audit, app) {
  if (!audit) return false;
  const auditStatus = String(audit.status || '').toLowerCase();
  if (['audit_completed', 'completed', 'audit_successful'].includes(auditStatus)) {
    return true;
  }
  const appStatus = String(app?.status || '').toLowerCase();
  if ([
    'audit_completed',
    'audit_report_submitted',
    'logsheet_created',
    'logsheet_signed',
    'application_successful',
    'agreement_sent',
    'agreement_signed',
    'agreement_finalised',
    'final_invoice_sent',
    'final_invoice_paid',
    'ready_for_certificate',
    'certificate_issued',
    'done'
  ].includes(appStatus)) {
    return true;
  }
  return false;
}

const sendClientEmail = async (clientId, subject, html) => {
  if (!clientId) return;
  try {
    const clientUser = await User.findById(clientId);
    if (clientUser && clientUser.email) {
      await sendEmail({
        to: clientUser.email.trim(),
        subject,
        html
      });
    }
  } catch (err) {
    console.error(`Failed to send audit email to client (${clientId}):`, err.message);
  }
};

// GET /api/audits (Admin: all, Client: own audits)
router.get('/', authenticateToken, async (req, res) => {
  try {
    let query = {};
    if (req.user.role === 'client') {
      const allowedClientIds = [req.user._id];
      if (req.user.parent_client_id) allowedClientIds.push(req.user.parent_client_id);
      const strIds = allowedClientIds.map(id => id.toString());

      const userApps = await Application.find({ client_id: { $in: allowedClientIds } }, '_id');
      const appIds = userApps.map(a => a._id);
      query.$or = [
        { client_id: { $in: strIds } },
        { client_id: { $in: allowedClientIds } },
        { application_id: { $in: appIds } }
      ];
    } else if (req.user.role === 'auditor' || req.user.role === 'inspector') {
      const userObjId = req.user._id;
      const userEmail = req.user.email?.toLowerCase();
      const userName = req.user.full_name || req.user.username;
      query.$or = [
        { inspector_id: userObjId },
        { 'auditors._id': userObjId },
        { 'auditors.email': userEmail },
        { 'auditors.name': userName }
      ];
    }
    const audits = await Audit.find(query)
      .populate('application_id', 'application_number status nc_reports site_name establishment_name site_id category application_type scope')
      .populate('inspector_id', 'full_name email phone')
      .sort({ finalized_date: -1, scheduled_date: -1, createdAt: -1 });

    // Fetch clients and staff users safely
    const clientIds = audits
      .map(a => a.client_id)
      .filter(id => id && mongoose.Types.ObjectId.isValid(id.toString()));
      
    const [clients, allStaffUsers] = await Promise.all([
      User.find({ _id: { $in: clientIds } }, 'company_name full_name'),
      Admin.find({}, 'full_name username email phone')
    ]);
    const clientMap = clients.reduce((acc, c) => ({ ...acc, [c._id.toString()]: c }), {});

    const formatted = audits.map(a => {
      const clientIdStr = a.client_id ? a.client_id.toString() : '';
      const client = clientMap[clientIdStr];
      
      const resolvedAuditors = (a.auditors || []).map(aud => {
        let audEmail = (aud.email || '').trim();
        let audContact = (aud.contact_number || '').trim();
        if (!audEmail && aud.name) {
          const matchUser = allStaffUsers.find(u => 
            (u.full_name && u.full_name.toLowerCase().trim() === aud.name.toLowerCase().trim()) ||
            (u.username && u.username.toLowerCase().trim() === aud.name.toLowerCase().trim()) ||
            (u.full_name && u.full_name.toLowerCase().includes(aud.name.toLowerCase().trim()))
          );
          if (matchUser) {
            audEmail = matchUser.email || '';
            audContact = audContact || matchUser.phone || '';
          }
        }
        return {
          _id: aud._id,
          name: aud.name,
          email: audEmail,
          contact_number: audContact,
          purpose: aud.purpose,
          role: aud.role || ''
        };
      });

      const inspectorName = resolvedAuditors.length > 0
        ? resolvedAuditors.map(aud => aud.name).join(', ')
        : (a.inspector_id ? a.inspector_id.full_name : 'Unassigned');

      const inspectorEmail = resolvedAuditors.length > 0
        ? resolvedAuditors.map(aud => aud.email).filter(Boolean).join(', ')
        : (a.inspector_id ? a.inspector_id.email : '');

      const resolvedSiteName = a.application_id?.site_name || a.application_id?.establishment_name || 'Manufacturing Site';

      const combinedNc = [...(a.nc_reports || [])];
      const appNcList = a.application_id?.nc_reports || [];
      appNcList.forEach(appNc => {
        const isMatch = combinedNc.some(c => {
          if (c._id && appNc._id && String(c._id) === String(appNc._id)) return true;
          if (c.text && appNc.text && c.text.trim().toLowerCase() === appNc.text.trim().toLowerCase()) return true;
          return false;
        });
        if (!isMatch) {
          combinedNc.push({
            _id: appNc._id,
            text: appNc.text,
            document_url: appNc.url,
            url: appNc.url,
            client_response: appNc.client_response,
            correction_document_url: appNc.client_response_url,
            client_response_url: appNc.client_response_url,
            admin_reply: appNc.admin_reply,
            status: appNc.status,
            flagged_at: appNc.flagged_at
          });
        }
      });

      return {
        _id: a._id.toString(),
        id: a._id.toString(),
        application_id: a.application_id,
        applications: a.application_id ? { 
          application_number: a.application_id.application_number,
          site_name: resolvedSiteName,
          status: a.application_id.status
        } : null,
        profiles: { company_name: client?.company_name || client?.full_name || 'Unknown Client' },
        company_name: client?.company_name || client?.full_name || 'Unknown Client',
        inspector_id: a.inspector_id,
        inspectors: { full_name: inspectorName, email: inspectorEmail },
        site_name: resolvedSiteName,
        sites: { name: resolvedSiteName },
        audit_type: a.audit_type || 'Initial',
        stage: a.stage || 1,
        status: a.status || 'scheduled',
        proposed_dates: a.proposed_dates || [],
        selected_dates: a.selected_dates || [],
        finalized_date: a.finalized_date,
        auditors: resolvedAuditors,
        nc_reports: combinedNc,
        scheduled_date: a.scheduled_date || a.finalized_date || a.selected_dates?.[0],
        completed_at: a.completed_at || (['audit_completed', 'completed', 'done', 'inspection_completed'].includes(a.status) ? a.updatedAt : null),
        report_url: a.report_url || a.report_file_url || a.document_url,
        notes: a.notes,
        findings: a.findings,
        client_unavailable: a.client_unavailable,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      };
    });

    formatted.sort((a, b) => {
      const dateA = new Date(a.finalized_date || a.scheduled_date || (a.proposed_dates && a.proposed_dates[0]) || a.createdAt || 0).getTime();
      const dateB = new Date(b.finalized_date || b.scheduled_date || (b.proposed_dates && b.proposed_dates[0]) || b.createdAt || 0).getTime();
      return dateB - dateA;
    });

    res.json({ data: formatted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits (Create custom scheduled audit)
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { application_id, inspector_id, site_id, client_id, scheduled_date, audit_type, notes } = req.body;
    const audit = new Audit({
      application_id: application_id || undefined,
      client_id: client_id || 'system',
      inspector_id: inspector_id || undefined,
      site_id: site_id || undefined,
      finalized_date: scheduled_date ? new Date(scheduled_date) : undefined,
      scheduled_date: scheduled_date ? new Date(scheduled_date) : undefined,
      audit_type: audit_type || 'Initial',
      notes: notes || '',
      status: 'scheduled'
    });
    const saved = await audit.save();
    if (inspector_id && mongoose.Types.ObjectId.isValid(String(inspector_id))) {
      await createNotification(
        String(inspector_id),
        'New Audit Assigned 📋',
        `You have been assigned a new ${audit_type || 'Initial'} audit${scheduled_date ? ` for ${new Date(scheduled_date).toDateString()}` : ''}.`,
        'info',
        `/audit/${application_id || saved._id}`
      );
    }
    res.status(201).json({ data: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/audits/:id (Update custom scheduled audit status/findings)
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { status, findings } = req.body;
    const updated = await Audit.findByIdAndUpdate(
      req.params.id,
      { status, notes: findings },
      { new: true }
    );
    res.json({ data: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/audits/application/:appId
router.get('/application/:appId', authenticateToken, async (req, res) => {
  try {
    let audits = await Audit.find({ application_id: req.params.appId }).sort({ stage: 1, createdAt: 1 });
    const targetApp = await Application.findById(req.params.appId);

    if (!audits || audits.length === 0) {
      if (targetApp && targetApp.nc_reports?.length > 0) {
        // Return synthetic audit with the NC reports
        const synthetic = [{
          application_id: targetApp._id,
          stage: 1,
          status: targetApp.status || 'nc_flagged',
          nc_reports: targetApp.nc_reports.map(r => ({
            _id: r._id,
            text: r.text,
            document_url: r.url,
            url: r.url,
            client_response: r.client_response,
            correction_document_url: r.client_response_url,
            client_response_url: r.client_response_url,
            admin_reply: r.admin_reply,
            status: r.status,
            flagged_at: r.flagged_at
          }))
        }];
        return res.json({ data: synthetic });
      }
      return res.json({ data: [] });
    }

    // Merge application nc_reports into audit[0] if needed
    if (targetApp && targetApp.nc_reports?.length > 0) {
      audits = audits.map((a, idx) => {
        const auditObj = a.toObject ? a.toObject() : { ...a };
        if (idx === 0) {
          const combined = [...(auditObj.nc_reports || [])];
          targetApp.nc_reports.forEach(appNc => {
            const isMatch = combined.some(c => {
              if (c._id && appNc._id && String(c._id) === String(appNc._id)) return true;
              if (c.text && appNc.text && c.text.trim().toLowerCase() === appNc.text.trim().toLowerCase()) return true;
              return false;
            });
            if (!isMatch) {
              combined.push({
                _id: appNc._id,
                text: appNc.text,
                document_url: appNc.url,
                url: appNc.url,
                client_response: appNc.client_response,
                correction_document_url: appNc.client_response_url,
                client_response_url: appNc.client_response_url,
                admin_reply: appNc.admin_reply,
                status: appNc.status,
                flagged_at: appNc.flagged_at
              });
            }
          });
          auditObj.nc_reports = combined;
        }
        return auditObj;
      });
    }

    // Check permission
    const allowedClientIds = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
    if (!isStaffUser(req.user, req.userModelType) && audits[0].client_id && !allowedClientIds.includes(audits[0].client_id.toString())) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json({ data: audits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/propose-dates (Audit Manager or Auditor)
router.post('/propose-dates', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { application_id, client_id, dates, stage } = req.body;
    const dateList = Array.isArray(dates) ? dates.filter(Boolean) : (dates ? [dates] : []);
    if (dateList.length === 0) {
      return res.status(400).json({ error: 'Please provide a proposed audit date' });
    }

    // Check for past dates
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (const d of dateList) {
      const dt = new Date(d);
      dt.setHours(0, 0, 0, 0);
      if (isNaN(dt.getTime()) || dt < today) {
        return res.status(400).json({ error: 'Proposed audit date cannot be in the past. Please select a future date.' });
      }
    }

    let targetApp = null;
    let resolvedClientId = client_id;
    if (application_id) {
      targetApp = await Application.findById(application_id);
      if (targetApp && targetApp.client_id) {
        resolvedClientId = targetApp.client_id.toString();
      }
    }

    // Enforce: Admin must not be able to propose audit date if initial product is not approved for GSO application
    if (targetApp) {
      const cat = String(targetApp.category || '').toLowerCase();
      const type = String(targetApp.application_type || '').toLowerCase();
      const scheme = String(targetApp.scheme || '').toLowerCase();
      const isGso = cat.includes('gso') || cat.includes('uae') || type.includes('gso') || scheme.includes('gso');
      const isRenewalOrSurveillance = type === 'renewal' || type === 'surveillance';

      if (isGso && !isRenewalOrSurveillance) {
        const ip = await InitialProductApplication.findOne({ application_id: targetApp._id });
        const isApproved = Boolean(
          (ip && ip.status === 'initial_product_approved') ||
          targetApp.status === 'initial_product_approved' ||
          targetApp.is_initial_product_approved
        );
        if (!isApproved) {
          return res.status(400).json({
            error: 'Audit dates cannot be proposed for this UAE/GSO application because the Initial Product has not been approved yet. Initial Product must be approved first.'
          });
        }
      }
    }

    let audit = await Audit.findOne({ application_id, stage: stage || 1 });
    if (audit && isAuditConcluded(audit, targetApp)) {
      return res.status(400).json({ error: 'Audit has already been concluded/completed. Audit dates and auditors can no longer be modified.' });
    }
    if (!audit) {
      audit = new Audit({ application_id, client_id: resolvedClientId, stage: stage || 1 });
    }
    
    audit.client_id = resolvedClientId;
    audit.proposed_dates = dateList;
    audit.client_unavailable = false;
    audit.selected_dates = [];
    audit.finalized_date = null;
    audit.scheduled_date = null;
    audit.status = 'dates_proposed';
    await audit.save();

    if (application_id) {
      await Audit.deleteMany({
        application_id,
        stage: stage || 1,
        _id: { $ne: audit._id }
      });
    }

    if (application_id) {
      const statusToSet = 'dates_proposed';
      
      const updatedApp = await Application.findByIdAndUpdate(application_id, {
        status: statusToSet,
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: statusToSet,
            changedAt: new Date(),
            changedBy: req.user._id,
            note: `Admin proposed audit date to client for Stage ${stage || 1}.`,
          }
        }
      }, { new: true });
      if (updatedApp) emitApplicationUpdate(updatedApp, statusToSet);
    }

    await createNotification(
      resolvedClientId,
      'Audit Date Proposed 🗓️',
      `The admin has proposed an audit date for your ${stage === 2 ? 'Stage 2 ' : ''}audit. Please confirm your availability or let us know if you are not available.`,
      'info',
      '/applications'
    );

    // Send email to client
    const appDoc = await Application.findById(application_id);
    const appRef = appDoc?.application_number || 'HFA Audit';
    await sendClientEmail(
      client_id,
      `Action Required: Audit Date Proposed for Application ${appRef} 🗓️`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
          <div style="background: linear-gradient(135deg, #15803d, #166534); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
            <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Action Required: Audit Date Proposed</p>
          </div>
          <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
            <h3 style="color: #1e293b; margin-top: 0;">Please Confirm Your Proposed Audit Date</h3>
            <p style="font-size: 14px; color: #475569; line-height: 1.6;">
              HFA Administration has proposed an audit date for your application (Ref: <strong>${appRef}</strong>). Please log in to your portal account to confirm the date or submit your alternative availability note.
            </p>
            <div style="text-align: center; margin-top: 24px;">
              <a href="${clientPortalUrl}/audits" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                Review Audit Date
              </a>
            </div>
          </div>
        </div>
      `
    );

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/select-dates (Client)
const handleClientAuditDateResponse = async (req, res) => {
  try {
    const auditId = req.body.audit_id || req.params.id;
    const { selected_dates, unavailable, remarks, client_availability_note } = req.body;
    const noteText = (client_availability_note || remarks || '').trim();

    const audit = await Audit.findById(auditId);
    if (!audit) return res.status(404).json({ error: 'Audit not found' });

    const allowedClientIds = [req.user._id.toString(), req.user.parent_client_id?.toString()].filter(Boolean);
    if (!allowedClientIds.includes(audit.client_id?.toString())) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (unavailable) {
      if (!noteText) {
        return res.status(400).json({ error: 'Please provide your alternative availability dates or notes when declining proposed audit dates.' });
      }
      audit.client_unavailable = true;
      audit.client_availability_note = noteText;
      audit.status = 'dates_rejected';
      await audit.save();

      const updatedApp = await Application.findByIdAndUpdate(audit.application_id, {
        status: 'dates_rejected',
        client_audit_availability_note: noteText,
        client_availability_note: noteText,
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: 'dates_rejected',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: `Client rejected proposed audit dates. Alternative availability: ${noteText}`,
          }
        }
      }, { new: true });
      if (updatedApp) emitApplicationUpdate(updatedApp, 'dates_rejected');
      
      const admins = await Admin.find({});
      for (const admin of admins) {
        await createNotification(
          admin._id,
          'Audit Date Rejected ❌',
          `Client is unavailable on the proposed audit date.${noteText ? ` Proposed availability: "${noteText}".` : ''} Please propose a new date.`,
          'warning',
          `/applications/${audit.application_id}/processing`
        );
      }
      return res.json({ data: audit, application: updatedApp });
    } else {
      const datesArray = Array.isArray(selected_dates) ? selected_dates.filter(Boolean) : (selected_dates ? [selected_dates] : []);
      if (datesArray.length === 0) {
        return res.status(400).json({ error: 'Please confirm the proposed audit date or mark as unavailable' });
      }
      audit.selected_dates = datesArray;
      audit.client_unavailable = false;
      if (datesArray.length === 1) {
        audit.scheduled_date = new Date(datesArray[0]);
        audit.finalized_date = new Date(datesArray[0]);
      }
      audit.status = 'dates_accepted';
      await audit.save();

      const updatedApp = await Application.findByIdAndUpdate(audit.application_id, {
        status: 'dates_accepted',
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: 'dates_accepted',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: 'Client confirmed proposed audit date.',
          }
        }
      }, { new: true });
      if (updatedApp) emitApplicationUpdate(updatedApp, 'dates_accepted');

      const admins = await Admin.find({});
      for (const admin of admins) {
        await createNotification(
          admin._id,
          'Audit Date Accepted ✅',
          `Client has confirmed the proposed audit date: ${new Date(datesArray[0]).toDateString()}. Please finalize and assign auditor(s).`,
          'success',
          '/applications'
        );
      }
    }

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

router.post('/select-dates', authenticateToken, handleClientAuditDateResponse);
router.post('/:id/respond-dates', authenticateToken, handleClientAuditDateResponse);
router.post('/respond-dates/:id', authenticateToken, handleClientAuditDateResponse);

// POST /api/audits/finalize-date (Audit Manager or Auditor confirms final date)
router.post('/finalize-date', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { audit_id, finalized_date } = req.body;
    const audit = await Audit.findById(audit_id);
    if (!audit) return res.status(404).json({ error: 'Audit not found' });

    const targetApp = await Application.findById(audit.application_id);
    if (isAuditConcluded(audit, targetApp)) {
      return res.status(400).json({ error: 'Audit has already been concluded/completed. Audit dates and auditors can no longer be modified.' });
    }

    const chosenDate = finalized_date || audit.finalized_date || (audit.selected_dates && audit.selected_dates[0]);
    if (!chosenDate) {
      return res.status(400).json({ error: 'No audit date provided to finalize' });
    }

    audit.finalized_date = new Date(chosenDate);
    audit.scheduled_date = new Date(chosenDate);
    audit.status = 'date_finalized';
    await audit.save();

    // Update application status to date_finalized with proper statusHistory entry
    const updatedApp = await Application.findByIdAndUpdate(audit.application_id, {
      status: 'date_finalized',
      updated_at: new Date(),
      $push: {
        statusHistory: {
          status: 'date_finalized',
          changedAt: new Date(),
          changedBy: req.user._id,
          note: `Audit date finalized: ${new Date(chosenDate).toDateString()}. An auditor will be assigned shortly.`,
        }
      }
    }, { new: true });
    if (updatedApp) emitApplicationUpdate(updatedApp, 'date_finalized');

    // Notify client
    await createNotification(
      audit.client_id,
      'Audit Date Confirmed 📅',
      `HFA has confirmed your audit date: ${new Date(finalized_date).toDateString()}. An auditor will be assigned shortly.`,
      'success',
      '/applications'
    );

    const appRef = updatedApp?.application_number || 'HFA Audit';
    const dateStr = new Date(finalized_date).toDateString();
    await sendClientEmail(
      audit.client_id,
      `Audit Date Confirmed: ${dateStr} (${appRef}) 📅`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
          <div style="background: linear-gradient(135deg, #15803d, #166534); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
            <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Date Confirmed</p>
          </div>
          <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
            <h3 style="color: #1e293b; margin-top: 0;">Your Audit Date Has Been Confirmed</h3>
            <p style="font-size: 14px; color: #475569; line-height: 1.6;">
              HFA Administration has confirmed your final audit date: <strong>${dateStr}</strong> for application <strong>${appRef}</strong>. An auditor will be assigned to your session shortly.
            </p>
            <div style="text-align: center; margin-top: 24px;">
              <a href="${clientPortalUrl}/audits" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                View Audit Schedule
              </a>
            </div>
          </div>
        </div>
      `
    );

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// POST /api/audits/reschedule-date (Audit Manager or Auditor reschedules date to a specific date)
router.post('/reschedule-date', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { audit_id, application_id, stage, new_date, reason } = req.body;
    if (!new_date) {
      return res.status(400).json({ error: 'Please provide a valid new audit date' });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const targetDate = new Date(new_date);
    targetDate.setHours(0, 0, 0, 0);
    if (isNaN(targetDate.getTime()) || targetDate < today) {
      return res.status(400).json({ error: 'Rescheduled date cannot be in the past. Please select a valid future date.' });
    }

    let audit = null;
    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
    }
    if (!audit && application_id && mongoose.Types.ObjectId.isValid(application_id)) {
      audit = await Audit.findOne({ application_id, ...(stage ? { stage: Number(stage) } : {}) }).sort({ stage: 1 });
    }
    if (!audit) return res.status(404).json({ error: 'Audit record not found' });

    const app = await Application.findById(audit.application_id);
    if (isAuditConcluded(audit, app)) {
      return res.status(400).json({ error: 'Audit has already been concluded/completed. Audit dates and auditors can no longer be modified.' });
    }

    const previousDate = audit.finalized_date || audit.scheduled_date;
    const prevDateStr = previousDate ? new Date(previousDate).toDateString() : 'Pending';
    const newDateObj = new Date(new_date);
    const dateStr = newDateObj.toDateString();

    audit.finalized_date = newDateObj;
    audit.scheduled_date = newDateObj;
    audit.selected_dates = [newDateObj];
    audit.proposed_dates = [newDateObj];
    audit.client_unavailable = false;

    const hasAuditors = Array.isArray(audit.auditors) && audit.auditors.length > 0;
    audit.status = hasAuditors ? 'auditors_assigned' : 'date_finalized';
    await audit.save();

    const targetAppStatus = hasAuditors ? 'audit_assigned' : 'date_finalized';
    const reasonStr = reason && reason.trim() ? ` (Reason: ${reason.trim()})` : '';
    const note = `Audit date rescheduled from ${prevDateStr} to ${dateStr}${reasonStr}.`;

    const updatedApp = await Application.findByIdAndUpdate(
      audit.application_id,
      {
        status: targetAppStatus,
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: targetAppStatus,
            changedAt: new Date(),
            changedBy: req.user._id,
            note
          }
        }
      },
      { new: true }
    ).populate('client_id');
    if (updatedApp) emitApplicationUpdate(updatedApp, targetAppStatus);

    // Notify client in-app
    await createNotification(
      audit.client_id,
      'Audit Date Rescheduled 📅',
      `Your audit date has been rescheduled to ${dateStr}${reasonStr}.`,
      'info',
      '/applications'
    );

    const appRef = updatedApp?.application_number || 'HFA Audit';
    const companyName = updatedApp?.client_id?.company_name || updatedApp?.company_name || updatedApp?.establishment_name || 'HFA Client Facility';

    // Email client
    await sendClientEmail(
      audit.client_id,
      `Audit Date Rescheduled: ${dateStr} (${appRef}) 📅`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
          <div style="background: linear-gradient(135deg, #1d4ed8, #1e40af); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
            <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Date Rescheduled</p>
          </div>
          <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
            <h3 style="color: #1e293b; margin-top: 0;">Audit Reschedule Notification</h3>
            <p style="font-size: 14px; color: #475569; line-height: 1.6;">
              Please be advised that the audit date for application <strong>${appRef}</strong> has been rescheduled to:
            </p>
            <div style="background-color: #eff6ff; border: 1.5px solid #bfdbfe; padding: 16px; border-radius: 8px; margin: 16px 0; text-align: center;">
              <span style="font-size: 18px; font-weight: 800; color: #1e40af;">📅 ${dateStr}</span>
              ${reason ? `<div style="font-size: 13px; color: #475569; margin-top: 8px;"><strong>Reason:</strong> ${reason.trim()}</div>` : ''}
            </div>
            <div style="text-align: center; margin-top: 24px;">
              <a href="${clientPortalUrl}/audits" style="display: inline-block; padding: 12px 24px; background-color: #1d4ed8; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                View Audit Schedule
              </a>
            </div>
          </div>
        </div>
      `
    );

    // Email assigned auditors about the reschedule
    if (hasAuditors) {
      for (const auditor of audit.auditors) {
        if (!auditor?.email) continue;
        try {
          await sendEmail({
            to: auditor.email.trim(),
            subject: `Audit Rescheduled: ${companyName} (${appRef}) - New Date: ${dateStr}`,
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
                <div style="background: linear-gradient(135deg, #1d4ed8, #1e40af); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
                  <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
                  <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Schedule Update</p>
                </div>
                <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
                  <h3 style="color: #1e293b; margin-top: 0;">Audit Rescheduled</h3>
                  <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                    Hello <strong>${auditor.name || 'Auditor'}</strong>,<br/><br/>
                    The audit session for <strong>${companyName}</strong> (${appRef}) has been rescheduled.
                  </p>
                  <div style="background-color: #eff6ff; border: 1.5px solid #bfdbfe; padding: 16px; border-radius: 8px; margin: 16px 0;">
                    <div style="font-size: 14px; color: #1e40af; font-weight: 700;">New Audit Date: ${dateStr}</div>
                    ${previousDate ? `<div style="font-size: 12.5px; color: #64748b; margin-top: 4px;">Previous Date: ${prevDateStr}</div>` : ''}
                    ${reason ? `<div style="font-size: 12.5px; color: #475569; margin-top: 4px;">Reason: ${reason.trim()}</div>` : ''}
                  </div>
                </div>
              </div>
            `
          });
        } catch (_) {}
      }
    }

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/cancel-date (Audit Manager or Auditor cancels finalized/scheduled date)
router.post('/cancel-date', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { audit_id, application_id, stage, reason } = req.body;
    let audit = null;
    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
    }
    if (!audit && application_id && mongoose.Types.ObjectId.isValid(application_id)) {
      audit = await Audit.findOne({ application_id, ...(stage ? { stage: Number(stage) } : {}) }).sort({ stage: 1 });
    }
    if (!audit) return res.status(404).json({ error: 'Audit record not found' });

    const app = await Application.findById(audit.application_id);
    if (isAuditConcluded(audit, app)) {
      return res.status(400).json({ error: 'Audit has already been concluded/completed. Audit dates and auditors can no longer be modified.' });
    }

    const previousDate = audit.finalized_date || audit.scheduled_date;
    const prevDateStr = previousDate ? new Date(previousDate).toDateString() : 'N/A';

    audit.finalized_date = null;
    audit.scheduled_date = null;
    audit.selected_dates = [];
    audit.proposed_dates = [];
    audit.status = 'cancelled';
    audit.client_unavailable = false;
    audit.client_availability_note = reason && reason.trim() ? `Cancelled by Admin: ${reason.trim()}` : 'Audit date cancelled by Administration';
    await audit.save();

    // Check if other stages exist and are active
    const otherAudits = await Audit.find({ application_id: app._id, _id: { $ne: audit._id } });
    const hasOtherActiveDate = otherAudits.some(a => a.status !== 'cancelled' && a.finalized_date);

    let newAppStatus = app.status;
    if (!hasOtherActiveDate) {
      const typeLower = String(app.application_type || '').toLowerCase();
      const isRenewal = typeLower.includes('renewal') || app.is_renewal;
      const isSurv = typeLower.includes('surveillance') || app.is_surveillance;
      if (isRenewal || isSurv) {
        newAppStatus = 'approved';
      } else if (app.status === 'initial_product_approved' || app.is_initial_product_approved) {
        newAppStatus = 'initial_product_approved';
      } else if (app.initial_payment_confirmed || app.initial_invoice_paid) {
        newAppStatus = 'payment_received';
      } else {
        newAppStatus = 'approved';
      }
    }

    const reasonStr = reason && reason.trim() ? ` (Reason: ${reason.trim()})` : '';
    const note = `Audit date (${prevDateStr}) cancelled by administration${reasonStr}. Awaiting new audit date proposal.`;

    const updatedApp = await Application.findByIdAndUpdate(
      app._id,
      {
        status: newAppStatus,
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: newAppStatus,
            changedAt: new Date(),
            changedBy: req.user._id,
            note
          }
        }
      },
      { new: true }
    ).populate('client_id');
    if (updatedApp) emitApplicationUpdate(updatedApp, newAppStatus);

    // Notify client in-app
    await createNotification(
      audit.client_id,
      'Audit Date Cancelled ⚠️',
      `The scheduled audit date (${prevDateStr}) has been cancelled by administration${reasonStr}. A new date will be scheduled shortly.`,
      'warning',
      '/applications'
    );

    const appRef = updatedApp?.application_number || 'HFA Audit';
    const companyName = updatedApp?.client_id?.company_name || updatedApp?.company_name || updatedApp?.establishment_name || 'HFA Client Facility';

    // Email client
    await sendClientEmail(
      audit.client_id,
      `Audit Date Cancelled: ${appRef} ⚠️`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
          <div style="background: linear-gradient(135deg, #dc2626, #b91c1c); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
            <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Date Cancelled</p>
          </div>
          <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
            <h3 style="color: #1e293b; margin-top: 0;">Audit Schedule Update</h3>
            <p style="font-size: 14px; color: #475569; line-height: 1.6;">
              Please be informed that the scheduled audit date (<strong>${prevDateStr}</strong>) for application <strong>${appRef}</strong> has been cancelled by administration.
            </p>
            ${reason ? `<div style="background-color: #fef2f2; border: 1px solid #fecaca; padding: 12px 16px; border-radius: 8px; margin: 16px 0; font-size: 13px; color: #991b1b;"><strong>Reason:</strong> ${reason.trim()}</div>` : ''}
            <p style="font-size: 13px; color: #64748b;">A new audit date will be proposed or scheduled for your facility shortly.</p>
          </div>
        </div>
      `
    );

    // Email auditors
    if (Array.isArray(audit.auditors) && audit.auditors.length > 0) {
      for (const auditor of audit.auditors) {
        if (!auditor?.email) continue;
        try {
          await sendEmail({
            to: auditor.email.trim(),
            subject: `Audit Session Cancelled: ${companyName} (${appRef})`,
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
                <div style="padding: 24px; background: white; border-radius: 8px;">
                  <h3 style="color: #dc2626; margin-top: 0;">Audit Session Cancelled</h3>
                  <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                    Hello <strong>${auditor.name || 'Auditor'}</strong>,<br/><br/>
                    The audit session for <strong>${companyName}</strong> (${appRef}) previously scheduled for <strong>${prevDateStr}</strong> has been cancelled.
                  </p>
                  ${reason ? `<p style="font-size: 13px; color: #64748b;">Reason: ${reason.trim()}</p>` : ''}
                </div>
              </div>
            `
          });
        } catch (_) {}
      }
    }

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/assign-auditors (Audit Manager ONLY)
router.post('/assign-auditors', authenticateToken, requireAuditManager, async (req, res) => {
  try {
    const { audit_id, application_id, stage, auditors } = req.body;
    let audit = null;
    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id).populate('application_id');
    }
    if (!audit && (application_id || audit_id)) {
      const targetAppId = application_id || audit_id;
      if (mongoose.Types.ObjectId.isValid(targetAppId)) {
        audit = await Audit.findOne({ application_id: targetAppId, ...(stage ? { stage } : {}) })
          .sort({ stage: 1 })
          .populate('application_id');
      }
    }
    if (!audit) return res.status(404).json({ error: 'Audit not found' });

    const targetApp = audit.application_id?._id ? audit.application_id : await Application.findById(audit.application_id);
    if (isAuditConcluded(audit, targetApp)) {
      return res.status(400).json({ error: 'Audit has already been concluded/completed. Assigned auditors can no longer be modified.' });
    }

    const wasAlreadyAssigned = Array.isArray(audit.auditors) && audit.auditors.length > 0;
    audit.auditors = Array.isArray(auditors) ? auditors : [];
    audit.status = 'auditors_assigned';
    await audit.save();

    const targetStatus = 'audit_assigned';
    const histEntry = {
      status: targetStatus,
      changedAt: new Date(),
      changedBy: req.user._id,
      note: wasAlreadyAssigned ? `Auditors reassigned/updated: ${auditors.map(a => a.name).filter(Boolean).join(', ')}` : `Auditors assigned: ${auditors.map(a => a.name).filter(Boolean).join(', ')}`,
    };

    // Update application status to audit_assigned
    const app = await Application.findByIdAndUpdate(
      audit.application_id?._id || audit.application_id,
      {
        status: targetStatus,
        updated_at: new Date(),
        $push: { statusHistory: histEntry }
      },
      { new: true }
    ).populate('client_id');
    if (app) emitApplicationUpdate(app, targetStatus);

    let siteName = app?.site_name || app?.establishment_name || '';
    if (app?.site_id) {
      try {
        const Site = mongoose.model('Site');
        if (mongoose.Types.ObjectId.isValid(app.site_id)) {
          const s = await Site.findById(app.site_id).lean();
          if (s && s.name) siteName = s.name;
        }
      } catch (sErr) {}
    }
    if (!siteName) {
      siteName = app?.establishment_name || app?.establishment_address || 'Main Facility Site';
    }

    const companyName = app?.client_id?.company_name || app?.company_name || app?.establishment_name || 'HFA Client Facility';
    const appRef = app?.application_number || 'HFA Audit';
    const auditDate = audit.finalized_date 
      ? new Date(audit.finalized_date).toDateString() 
      : (audit.selected_dates?.[0] ? new Date(audit.selected_dates[0]).toDateString() : 'To Be Confirmed');

    const adminUrl = getAdminUrl();
    const loginUrl = `${adminUrl}/login`;

    let emailFailures = 0;

    // Send email notifications to each assigned auditor & copy superadmins
    for (const auditor of auditors) {
      if (!auditor || !auditor.email || !auditor.email.trim()) continue;
      try {
        await sendEmail({
          to: auditor.email.trim(),
          subject: `Audit Assignment Notification: ${companyName} - ${siteName} (${appRef})`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
              <div style="background: linear-gradient(135deg, #15803d, #166534); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
                <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
                <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Assignment Notification</p>
              </div>
              <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
                <h3 style="color: #1e293b; margin-top: 0;">You have been assigned to conduct an audit</h3>
                <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                  Hello <strong>${auditor.name || 'Auditor'}</strong>,<br/><br/>
                  You have been assigned to conduct the halal certification audit for <strong>${companyName}</strong> (Site: <strong>${siteName}</strong>, Application Ref: <strong>${appRef}</strong>).
                </p>
                <div style="background-color: #f1f5f9; padding: 16px; border-radius: 8px; margin: 20px 0;">
                  <h4 style="margin: 0 0 8px 0; color: #334155; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em;">Audit Schedule Details</h4>
                  <table style="width: 100%; font-size: 13.5px; color: #475569; border-collapse: collapse;">
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600; width: 130px;">Company:</td>
                      <td style="padding: 4px 0; font-weight: 700; color: #0f172a;">${companyName}</td>
                    </tr>
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600;">Site Name:</td>
                      <td style="padding: 4px 0; font-weight: 700; color: #0f172a;">${siteName}</td>
                    </tr>
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600;">Application Ref:</td>
                      <td style="padding: 4px 0;">${appRef}</td>
                    </tr>
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600;">Audit Date:</td>
                      <td style="padding: 4px 0; font-weight: 700; color: #15803d;">${auditDate}</td>
                    </tr>
                    ${auditor.purpose ? `
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600;">Purpose:</td>
                      <td style="padding: 4px 0;">${auditor.purpose}</td>
                    </tr>` : ''}
                    ${audit.notes ? `
                    <tr>
                      <td style="padding: 4px 0; font-weight: 600; vertical-align: top;">Notes:</td>
                      <td style="padding: 4px 0;">${audit.notes}</td>
                    </tr>` : ''}
                  </table>
                </div>
                <div style="text-align: center; margin-top: 24px;">
                  <a href="${loginUrl}" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px; box-shadow: 0 4px 6px -1px rgba(21, 128, 61, 0.2);">
                    Log In to Portal
                  </a>
                </div>
              </div>
            </div>
          `
        });
      } catch (emailErr) {
        console.error('Failed to send email to auditor:', emailErr);
        emailFailures++;
      }
    }

    await createNotification(
      audit.client_id,
      'Auditors Assigned 👨‍💼',
      `Auditors have been assigned for your upcoming audit for ${companyName} (${siteName}). Please check the audit details.`,
      'info',
      '/applications'
    );

    // Notify each assigned auditor in-app and via VAPID Web Push
    const notifiedAuditorIds = new Set();
    for (const auditor of Array.isArray(auditors) ? auditors : []) {
      let auditorUserId = auditor?._id || auditor?.id;
      if (!auditorUserId || !mongoose.Types.ObjectId.isValid(String(auditorUserId))) {
        const audEmail = (auditor?.email || '').trim().toLowerCase();
        if (audEmail) {
          const matchedAdmin = await Admin.findOne({ email: audEmail }).select('_id').lean().catch(() => null);
          if (matchedAdmin?._id) auditorUserId = matchedAdmin._id;
        }
      }
      const idStr = auditorUserId ? String(auditorUserId) : '';
      if (idStr && mongoose.Types.ObjectId.isValid(idStr) && !notifiedAuditorIds.has(idStr)) {
        notifiedAuditorIds.add(idStr);
        await createNotification(
          idStr,
          'New Audit Assigned 📋',
          `You have been assigned to audit ${companyName} (${siteName}) — ${appRef} on ${auditDate}.`,
          'info',
          `/audit/${audit.application_id?._id || audit.application_id || audit._id}`
        );
      }
    }

    const auditorNames = auditors.map(a => `${a.name || 'Auditor'}${a.role ? ` (${a.role.replace(/_/g, ' ')})` : ''}`).join(', ');
    await sendClientEmail(
      audit.client_id,
      `Audit Team Assigned: ${companyName} - ${siteName} (${appRef}) 👨‍💼`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;">
          <div style="background: linear-gradient(135deg, #15803d, #166534); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
            <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
            <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Team Assigned</p>
          </div>
          <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
            <h3 style="color: #1e293b; margin-top: 0;">Auditors Assigned for Your Audit</h3>
            <p style="font-size: 14px; color: #475569; line-height: 1.6;">
              An audit team has been assigned to conduct your Halal Certification audit for <strong>${companyName}</strong> (Site: <strong>${siteName}</strong>, Application Ref: <strong>${appRef}</strong>).
            </p>
            <div style="background-color: #f1f5f9; padding: 16px; border-radius: 8px; margin: 20px 0;">
              <h4 style="margin: 0 0 8px 0; color: #334155; font-size: 13px; text-transform: uppercase;">Audit Schedule Details</h4>
              <p style="margin: 0 0 6px 0; font-size: 14px; color: #0f172a;"><strong>Company:</strong> ${companyName}</p>
              <p style="margin: 0 0 6px 0; font-size: 14px; color: #0f172a;"><strong>Site Name:</strong> ${siteName}</p>
              <p style="margin: 0 0 6px 0; font-size: 14px; color: #0f172a;"><strong>Auditors:</strong> ${auditorNames}</p>
              <p style="margin: 0; font-size: 14px; color: #15803d;"><strong>Audit Date:</strong> ${auditDate}</p>
            </div>
            <div style="text-align: center; margin-top: 24px;">
              <a href="${clientPortalUrl}/audits" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                View Audit Details
              </a>
            </div>
          </div>
        </div>
      `
    );

    if (emailFailures > 0) {
      res.json({
        data: audit,
        warning: `Auditors assigned successfully, but ${emailFailures} email notifications failed to send (check server logs).`
      });
    } else {
      res.json({ data: audit });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// POST /api/audits/flag-nc (Audit Manager or Auditor - Flags an NC report)
router.post('/flag-nc', authenticateToken, requireAuditorOrManager, upload.single('nc_document'), async (req, res) => {
  try {
    const { audit_id, application_id, text } = req.body;
    let audit = null;

    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
    }

    let appId = application_id || audit?.application_id;

    if (!audit && appId && mongoose.Types.ObjectId.isValid(appId)) {
      audit = await Audit.findOne({ application_id: appId }).sort({ created_at: -1 });
    }

    let targetApp = null;
    if (appId && mongoose.Types.ObjectId.isValid(appId)) {
      targetApp = await Application.findById(appId);
    } else if (audit?.application_id) {
      targetApp = await Application.findById(audit.application_id);
      appId = audit.application_id;
    }

    if (!targetApp && !audit) {
      return res.status(404).json({ error: 'Audit or Application not found' });
    }

    // GSO/UAE/Dual-Stage Guard: NCs can only be recorded against Stage 2 audits.
    // Stage 1 (Initial Visit) is an assessment stage — no NC findings permitted.
    if (targetApp || audit) {
      const appForCheck = targetApp || await Application.findById(audit?.application_id);
      if (appForCheck) {
        const catLower = String(appForCheck.category || '').toLowerCase();
        const typeLower = String(appForCheck.application_type || '').toLowerCase();
        const schemeLower = String(appForCheck.scheme || '').toLowerCase();
        const isGSO = catLower.includes('gso') || catLower.includes('uae') || catLower.includes('dual') || typeLower.includes('gso') || schemeLower.includes('gso');

        if (isGSO) {
          // Resolve the actual audit stage to validate
          const allAuditsForApp = await Audit.find({ application_id: appForCheck._id });
          const stage1Audit = allAuditsForApp.find(a => (a.stage || 1) === 1) || allAuditsForApp[0];
          const isStage1Complete = stage1Audit?.status === 'audit_completed' || stage1Audit?.status === 'audit_successful';
          const stage2Audit = allAuditsForApp.find(a => a.stage === 2);

          // If audit was auto-resolved or targeted to Stage 1 but Stage 1 is complete and Stage 2 exists, re-target to Stage 2
          if ((!audit || audit.stage === 1) && isStage1Complete && stage2Audit) {
            audit = stage2Audit;
          }

          const resolvedAuditStage = audit?.stage || 1;
          if (resolvedAuditStage === 1 || (!isStage1Complete && resolvedAuditStage !== 2)) {
            return res.status(400).json({
              error: 'For GSO/UAE schemes, Non-Conformities (NC) cannot be raised during Stage 1 (Initial Visit). NC findings strictly belong to Stage 2 (Main Audit). Please complete Stage 1 and proceed to Stage 2 before flagging NCs.'
            });
          }
        }
      }
    }

    // Auto-create audit document if it did not exist
    if (!audit && targetApp) {
      audit = new Audit({
        application_id: targetApp._id,
        client_id: targetApp.client_id?.toString() || targetApp.user_id?.toString(),
        status: 'audit_completed',
        stage: 2,
        nc_reports: []
      });
    }

    let document_url = null;
    if (req.file) {
      document_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'audits');
    }

    const ncId = new mongoose.Types.ObjectId();
    const flaggedTime = new Date();
    const ncReportData = {
      _id: ncId,
      text: text || 'Non-Conformity flagged during audit inspection.',
      document_url,
      status: 'flagged',
      flagged_at: flaggedTime
    };

    if (audit) {
      if (!audit.nc_reports) audit.nc_reports = [];
      audit.nc_reports.push(ncReportData);
      await audit.save();
    }

    if (targetApp) {
      if (!targetApp.nc_reports) targetApp.nc_reports = [];
      targetApp.nc_reports.push({
        _id: ncId,
        text: text || 'Non-Conformity flagged during audit inspection.',
        url: document_url,
        status: 'flagged',
        flagged_at: flaggedTime
      });
      targetApp.status = 'nc_flagged';
      targetApp.updated_at = new Date();
      targetApp.statusHistory.push({
        status: 'nc_flagged',
        changedAt: new Date(),
        changedBy: req.user._id,
        note: `Non-Conformity report flagged: ${text || 'Corrective action required.'}`
      });
      await targetApp.save();
      emitApplicationUpdate(targetApp, 'nc_flagged');

      const clientId = targetApp.client_id || targetApp.user_id;
      if (clientId) {
        await createNotification(
          clientId,
          'Non-Conformity Report Flagged ⚠️',
          'An NC report has been flagged during your audit. Please upload corrective actions.',
          'warning',
          '/applications'
        );

        const appRef = targetApp.application_number || 'HFA Audit';
        await sendClientEmail(
          clientId,
          `Action Required: Non-Conformity (NC) Report Flagged (${appRef}) ⚠️`,
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #fecaca; border-radius: 12px;">
              <div style="background: linear-gradient(135deg, #dc2626, #991b1b); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
                <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
                <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Urgent: Non-Conformity Report Flagged</p>
              </div>
              <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
                <h3 style="color: #991b1b; margin-top: 0;">Corrective Action Required</h3>
                <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                  A Non-Conformity (NC) report has been flagged during your audit for application <strong>${appRef}</strong>. Corrective action is required before your certification can proceed.
                </p>
                <div style="background-color: #fef2f2; border: 1px solid #fecaca; padding: 16px; border-radius: 8px; margin: 20px 0;">
                  <h4 style="margin: 0 0 8px 0; color: #991b1b; font-size: 13px; text-transform: uppercase;">Auditor Findings</h4>
                  <p style="margin: 0; font-size: 14px; color: #7f1d1d;">${text || 'Non-Conformity flagged during audit.'}</p>
                </div>
                <div style="text-align: center; margin-top: 24px;">
                  <a href="${clientPortalUrl}/applications" style="display: inline-block; padding: 12px 24px; background-color: #dc2626; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                    Upload NC Correction
                  </a>
                </div>
              </div>
            </div>
          `
        );
      }
    }

    res.json({ data: audit, app: targetApp });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/resolve-nc (Client - Uploads NC Correction)
router.post('/resolve-nc', authenticateToken, upload.single('correction_document'), async (req, res) => {
  try {
    const { audit_id, application_id, report_id, response_text } = req.body;
    let audit = null;

    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
    }
    let appId = application_id || audit?.application_id;
    if (!audit && appId && mongoose.Types.ObjectId.isValid(appId)) {
      audit = await Audit.findOne({ application_id: appId }).sort({ created_at: -1 });
    }

    let correction_document_url = null;
    if (req.file) {
      correction_document_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'audits');
    }

    if (audit) {
      let report = report_id ? audit.nc_reports.id(report_id) : null;
      if (!report && audit.nc_reports && audit.nc_reports.length > 0) {
        report = audit.nc_reports.find(r => r.status === 'flagged') || audit.nc_reports[audit.nc_reports.length - 1];
      }

      if (report) {
        report.status = 'corrected';
        report.corrected_at = new Date();
        if (response_text) report.client_response = response_text;
        if (correction_document_url) report.correction_document_url = correction_document_url;
      }
      await audit.save();
    }

    if (appId && mongoose.Types.ObjectId.isValid(appId)) {
      const app = await Application.findById(appId);
      if (app) {
        if (app.nc_reports && app.nc_reports.length > 0) {
          const r = app.nc_reports[app.nc_reports.length - 1];
          r.status = 'client_responded';
          r.client_response = response_text;
          if (correction_document_url) r.client_response_url = correction_document_url;
          r.client_responded_at = new Date();
        }
        await app.save();
        emitApplicationUpdate(app, 'nc_responded');
      }
    }

    const admins = await Admin.find({});
    for (const admin of admins) {
      await createNotification(
        admin._id,
        'NC Report Corrected 🛠️',
        `Client has resolved the NC report.`,
        'success',
        '/applications'
      );
    }

    res.json({ data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/nc-reply (Admin - Replies to NC correction / provides feedback)
router.post('/nc-reply', authenticateToken, requireAdmin, upload.single('reply_document'), async (req, res) => {
  try {
    const { audit_id, application_id, reply_text } = req.body;
    let reply_doc_url = null;
    if (req.file) {
      reply_doc_url = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype, 'audits');
    }

    let audit = null;
    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
    }
    let appId = application_id || audit?.application_id;
    if (!audit && appId && mongoose.Types.ObjectId.isValid(appId)) {
      audit = await Audit.findOne({ application_id: appId }).sort({ created_at: -1 });
    }

    if (audit && audit.nc_reports && audit.nc_reports.length > 0) {
      const report = audit.nc_reports[audit.nc_reports.length - 1];
      report.admin_reply = reply_text || 'Admin reviewed your correction.';
      report.admin_reply_at = new Date();
      report.admin_reply_by = req.user._id;
      if (reply_doc_url) report.admin_reply_document_url = reply_doc_url;
      report.status = 'admin_replied';
      await audit.save();
    }

    if (appId && mongoose.Types.ObjectId.isValid(appId)) {
      const app = await Application.findById(appId);
      if (app) {
        if (!app.nc_reports) app.nc_reports = [];
        if (app.nc_reports.length > 0) {
          const report = app.nc_reports[app.nc_reports.length - 1];
          report.admin_reply = reply_text || 'Admin reviewed your correction.';
          report.admin_reply_at = new Date();
          report.admin_reply_by = req.user._id;
          if (reply_doc_url) report.admin_reply_document_url = reply_doc_url;
          report.status = 'admin_replied';
        } else {
          app.nc_reports.push({
            text: 'Non-Conformity review',
            admin_reply: reply_text || 'Admin reviewed your correction.',
            admin_reply_at: new Date(),
            admin_reply_by: req.user._id,
            admin_reply_document_url: reply_doc_url,
            status: 'admin_replied'
          });
        }
        await app.save();
        emitApplicationUpdate(app, 'nc_replied');

        const clientId = app.client_id || app.user_id;
        if (clientId) {
          await createNotification(
            clientId,
            'HFA Admin Replied to Your NC Correction 💬',
            `Admin has replied regarding your NC submission: "${reply_text ? reply_text.slice(0, 80) : 'See details in portal.'}"`,
            'info',
            '/applications'
          );
        }
      }
    }

    res.json({ message: 'Admin reply submitted successfully', data: audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/nc-close (Audit Manager or Auditor - Closes NC and advances application to NC Closed)
router.post('/nc-close', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { audit_id, application_id, report_id, note } = req.body;
    let appId = application_id;
    let audit = null;

    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id);
      if (audit && !appId) appId = audit.application_id;
    }

    if (!appId && audit?.application_id) appId = audit.application_id;
    if (!appId) return res.status(400).json({ error: 'Application ID is required' });

    if (audit) {
      if (audit.nc_reports && audit.nc_reports.length > 0) {
        if (report_id) {
          const r = audit.nc_reports.id(report_id) || audit.nc_reports.find(item => String(item._id) === String(report_id));
          if (r) r.status = 'closed';
        } else {
          audit.nc_reports.forEach(r => { r.status = 'closed'; });
        }
      }
      audit.nc_closed = true;
      audit.nc_closed_at = new Date();
      audit.status = 'audit_completed';
      await audit.save();
    }

    const currentApp = await Application.findById(appId);
    if (!currentApp) return res.status(404).json({ error: 'Application not found' });

    let nextAppStatus = 'nc_closed';

    currentApp.status = nextAppStatus;
    currentApp.nc_closed = true;
    currentApp.nc_closed_at = new Date();
    currentApp.updated_at = new Date();

    if (currentApp.nc_reports && currentApp.nc_reports.length > 0) {
      if (report_id) {
        const r = currentApp.nc_reports.id(report_id) || currentApp.nc_reports.find(item => String(item._id) === String(report_id));
        if (r) r.status = 'closed';
      } else {
        currentApp.nc_reports.forEach(r => { r.status = 'closed'; });
      }
    }

    if (!currentApp.statusHistory) currentApp.statusHistory = [];
    currentApp.statusHistory.push({
      status: 'nc_closed',
      changedAt: new Date(),
      changedBy: req.user._id,
      note: note || 'NC closed — all non-conformities reviewed, verified, and officially closed.'
    });

    await currentApp.save();
    emitApplicationUpdate(currentApp, 'nc_closed');

    const clientId = currentApp.client_id || currentApp.user_id;
    if (clientId) {
      await createNotification(
        clientId,
        'NC Closed — Non-Conformities Resolved ✅',
        'Your Non-Conformity items have been reviewed, accepted, and closed by HFA admin.',
        'success',
        '/applications'
      );
    }

    res.json({ data: currentApp, message: 'NC Closed successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/complete-clean (Audit Manager or Auditor - Marks audit stage as completed/audited)
router.post('/complete-clean', authenticateToken, requireAuditorOrManager, async (req, res) => {
  try {
    const { audit_id, application_id } = req.body;
    let audit = null;

    if (audit_id && mongoose.Types.ObjectId.isValid(audit_id)) {
      audit = await Audit.findById(audit_id).populate('application_id');
    }

    let appId = application_id || audit?.application_id?._id || audit?.application_id;

    if (!audit && appId && mongoose.Types.ObjectId.isValid(appId)) {
      audit = await Audit.findOne({ application_id: appId }).sort({ created_at: -1 });
    }

    let app = audit?.application_id;
    if (!app && appId && mongoose.Types.ObjectId.isValid(appId)) {
      app = await Application.findById(appId);
    }

    const hasOpenAuditNc = audit?.nc_reports && audit.nc_reports.some(r => r.status && r.status !== 'closed');
    const hasOpenAppNc = app?.nc_reports && app.nc_reports.some(r => r.status && r.status !== 'closed');
    if (hasOpenAuditNc || hasOpenAppNc) {
      return res.status(400).json({
        error: 'Cannot mark audit as completed with open Non-Conformities (NC). All NC reports must be closed before completing the audit.'
      });
    }

    if (audit) {
      audit.status = 'audit_completed';
      audit.completed_at = new Date();
      await audit.save();
    }

    const catLower = String(app?.category || '').toLowerCase();
    const typeLower = String(app?.application_type || '').toLowerCase();
    const schemeLower = String(app?.scheme || '').toLowerCase();
    const isSurveillance = typeLower.includes('surv') || catLower.includes('surv') || schemeLower.includes('surv') || app?.is_surveillance || (app?.surveillance_year && app?.surveillance_year > 0);
    const isDualStage = !isSurveillance && (catLower.includes('gso') || catLower.includes('uae') || catLower.includes('dual') || typeLower.includes('gso') || schemeLower.includes('gso'));
    const isFinalStage = !isDualStage || (audit?.stage === 2) || !audit;

    if (isFinalStage && app) {
      const updatedApp = await Application.findByIdAndUpdate(
        app._id,
        {
          status: 'audit_completed',
          updated_at: new Date(),
          $push: {
            statusHistory: {
              status: 'audit_completed',
              changedAt: new Date(),
              changedBy: req.user._id,
              note: 'Audit completed successfully. Ready for Audit Report submission.'
            }
          }
        },
        { new: true }
      );
      if (updatedApp) emitApplicationUpdate(updatedApp, 'audit_completed');

      const clientId = app.client_id || app.user_id;
      if (clientId) {
        await createNotification(
          clientId,
          'Audit Completed Successfully! 🎉',
          'Congratulations! Your audit session has been completed successfully.',
          'success',
          '/applications'
        );

        const appRef = app?.application_number || 'HFA Audit';
        await sendClientEmail(
          clientId,
          `Audit Completed Successfully: ${appRef} 🎉`,
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8fafc; border: 1px solid #bbf7d0; border-radius: 12px;">
              <div style="background: linear-gradient(135deg, #15803d, #166534); border-radius: 8px 8px 0 0; padding: 24px; text-align: center; color: white;">
                <h2 style="margin: 0; font-size: 22px; font-weight: 800;">Halal Food Authority</h2>
                <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Audit Session Completed</p>
              </div>
              <div style="padding: 24px; background: white; border-radius: 0 0 8px 8px;">
                <h3 style="color: #15803d; margin-top: 0;">Congratulations! Your Audit Session Has Concluded</h3>
                <p style="font-size: 14px; color: #475569; line-height: 1.6;">
                  Your audit session for application <strong>${appRef}</strong> has been marked as complete. All findings have been reviewed and closed.
                </p>
                <div style="text-align: center; margin-top: 24px;">
                  <a href="${clientPortalUrl}/applications" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: white; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px;">
                    Track Application Status
                  </a>
                </div>
              </div>
            </div>
          `
        );
      }
    } else if (app) {
      // Stage 1 of dual stage completed — advance to Stage 2 audit scheduling
      const allAudits = await Audit.find({ application_id: app._id });
      const stage2 = allAudits.find(a => a.stage === 2);
      let nextAppStatus = 'dates_proposed';
      if (stage2) {
        if (stage2.status === 'auditors_assigned') nextAppStatus = 'audit_assigned';
        else if (stage2.status === 'date_finalized') nextAppStatus = 'date_finalized';
        else if (stage2.status === 'dates_accepted') nextAppStatus = 'dates_accepted';
        else nextAppStatus = 'dates_proposed';
      }

      const updatedApp = await Application.findByIdAndUpdate(
        app._id,
        {
          status: nextAppStatus,
          updated_at: new Date(),
          $push: {
            statusHistory: {
              status: nextAppStatus,
              changedAt: new Date(),
              changedBy: req.user._id,
              note: 'Stage 1 audit completed successfully. Ready for Stage 2 audit scheduling.'
            }
          }
        },
        { new: true }
      );
      if (updatedApp) emitApplicationUpdate(updatedApp, nextAppStatus);

      const clientId = app.client_id || app.user_id;
      if (clientId) {
        await createNotification(
          clientId,
          'Stage 1 Audit Completed ✅',
          'Your Stage 1 audit has been completed successfully. You can now proceed with Stage 2 scheduling.',
          'info',
          '/applications'
        );
      }
    }

    res.json({ data: audit, app });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audits/submit-report (Admin - Submits final audit report)
router.post('/submit-report', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { application_id, audit_id } = req.body;
    let appId = application_id;
    if (!appId && audit_id) {
      const audit = await Audit.findById(audit_id);
      if (audit) appId = audit.application_id;
    }

    if (!appId) return res.status(400).json({ error: 'Application ID is required' });

    const updatedApp = await Application.findByIdAndUpdate(
      appId,
      {
        status: 'audit_report_submitted',
        updated_at: new Date(),
        $push: {
          statusHistory: {
            status: 'audit_report_submitted',
            changedAt: new Date(),
            changedBy: req.user._id,
            note: 'Official audit report submitted by HFA administration.'
          }
        }
      },
      { new: true }
    );

    if (updatedApp) emitApplicationUpdate(updatedApp, 'audit_report_submitted');

    const clientId = updatedApp?.client_id || updatedApp?.user_id;
    if (clientId) {
      await createNotification(
        clientId,
        'Audit Report Submitted 📄',
        'Your official audit report has been submitted.',
        'success',
        '/applications'
      );
    }

    res.json({ data: updatedApp });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;