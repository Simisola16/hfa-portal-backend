import mongoose from 'mongoose';
import Site from '../models/Site.js';
import Certificate from '../models/Certificate.js';
import Application from '../models/Application.js';

export const ADDON_BLOCKED_MESSAGE =
  'Add-on requests are only available for sites that have completed their certification application. ' +
  'Please finish your application first — you can register products for a new application under "Initial Product".';

const NOT_ISSUED_CERT_STATUSES = ['under_review', 'draft'];

const norm = (v) => String(v || '').trim().toLowerCase();

function buildIdVariants(ids) {
  const strIds = [...new Set(ids.filter(Boolean).map(String))];
  const objIds = strIds.filter(id => mongoose.isValidObjectId(id)).map(id => new mongoose.Types.ObjectId(id));
  return { strIds, objIds, all: [...strIds, ...objIds] };
}

/**
 * Work out which of a company's sites are eligible for Add-on requests.
 * A site is eligible only once its certification application is complete, i.e.:
 *   - a certificate has been issued for the site (any status other than draft / under_review), OR
 *   - its application reached "certificate_issued", OR
 *   - it is a migrated / existing-client site (has a client_code), which is already certified outside the portal.
 *
 * @param {Array<string|ObjectId>} clientIds  company id(s) (primary + parent)
 * @returns {{ sites: Array, eligibleSiteIds: string[], hasAnyEligible: boolean }}
 */
export async function getAddOnEligibility(clientIds) {
  const { strIds, all } = buildIdVariants(clientIds);
  if (strIds.length === 0) return { sites: [], eligibleSiteIds: [], hasAnyEligible: false };

  const [sites, certs, apps] = await Promise.all([
    Site.find({ client_id: { $in: all } }).select('_id name est_name trading_name client_code').lean(),
    Certificate.find({
      client_id: { $in: strIds },
      status: { $nin: NOT_ISSUED_CERT_STATUSES }
    }).select('site_id site_name').lean(),
    Application.find({
      client_id: { $in: all },
      status: 'certificate_issued'
    }).select('site_id site_name').lean()
  ]);

  const certSiteIds = new Set(certs.map(c => String(c.site_id || '')).filter(Boolean));
  const certSiteNames = new Set(certs.map(c => norm(c.site_name)).filter(Boolean));
  const appSiteIds = new Set(apps.map(a => String(a.site_id || '')).filter(Boolean));
  const appSiteNames = new Set(apps.map(a => norm(a.site_name)).filter(Boolean));

  const result = sites.map(s => {
    const id = String(s._id);
    const names = [s.name, s.est_name, s.trading_name].map(norm).filter(Boolean);
    const hasCert = certSiteIds.has(id) || names.some(n => certSiteNames.has(n));
    const hasCompletedApp = appSiteIds.has(id) || names.some(n => appSiteNames.has(n));
    const isMigrated = Boolean(s.client_code);
    const eligible = hasCert || hasCompletedApp || isMigrated;
    return {
      site_id: id,
      name: s.name || s.est_name || s.trading_name || 'Site',
      eligible,
      reason: eligible ? null : 'Certification application not yet completed'
    };
  });

  const eligibleSiteIds = result.filter(r => r.eligible).map(r => r.site_id);
  return { sites: result, eligibleSiteIds, hasAnyEligible: eligibleSiteIds.length > 0 };
}
