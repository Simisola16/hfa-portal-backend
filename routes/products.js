import express from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import AddOnApplication from '../models/AddOnApplication.js';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import Site from '../models/Site.js';
import { authenticateToken, isStaffUser } from '../middleware/auth.js';
import { createNotification } from '../lib/notifications.js';
import { emitAddOnUpdate } from '../lib/socket.js';
import { generateProductApprovalPdfBuffer } from '../services/productApprovalPdfGenerator.js';
import { getAddOnEligibility, ADDON_BLOCKED_MESSAGE } from '../lib/addOnEligibility.js';
const router = express.Router();

function canUserManageProducts(user, userModelType) {
  if (!user) return false;
  const userRoles = Array.isArray(user.roles) && user.roles.length > 0
    ? user.roles
    : (user.role ? [user.role] : []);
  if (
    userRoles.includes('superadmin') ||
    userRoles.includes('admin') ||
    user.role === 'superadmin' ||
    user.role === 'admin'
  ) {
    return true;
  }
  if (user.can_manage_products === true || user.can_manage_direct_products === true) {
    return true;
  }
  if (userModelType === 'Admin' || user.constructor?.modelName === 'Admin') {
    return true;
  }
  return isStaffUser(user, userModelType);
}

// Helper to enrich product records with client user information efficiently
async function enrichProductsWithClients(products) {
  if (!products || products.length === 0) return [];

  const userIds = [...new Set(products.map(p => {
    if (!p.client_id) return null;
    if (typeof p.client_id === 'object' && p.client_id._id) return p.client_id._id.toString();
    return p.client_id.toString();
  }).filter(Boolean))];

  const users = userIds.length > 0 
    ? await User.find({ _id: { $in: userIds } }, 'company_name full_name email phone').lean()
    : [];
  const userMap = {};
  users.forEach(u => { userMap[u._id.toString()] = u; });

  return products.map(p => {
    const clientIdStr = p.client_id ? (p.client_id._id ? p.client_id._id.toString() : p.client_id.toString()) : null;
    const clientObj = (p.client_id && typeof p.client_id === 'object' && p.client_id.company_name) 
      ? p.client_id 
      : (clientIdStr ? userMap[clientIdStr] : null);

    return {
      ...p,
      id: p._id.toString(),
      barcode: p.barcode || p.code || '',
      source: p.source || (p.notes?.toLowerCase().includes('administrator') || p.notes?.toLowerCase().includes('direct') ? 'admin' : 'client'),
      application_type: p.application_type || (p.notes?.toLowerCase().includes('direct') ? 'Direct' : (p.notes?.toLowerCase().includes('renewal') ? 'Renewal' : (p.notes?.toLowerCase().includes('add-on') || p.notes?.toLowerCase().includes('addon') ? 'Extension' : 'New'))),
      created_by: p.created_by,
      created_by_name: p.created_by_name || (p.source === 'admin' ? (p.notes?.replace(/.*by\s+/i, '') || 'Admin') : ''),
      last_modified_by: p.last_modified_by,
      last_modified_by_name: p.last_modified_by_name || '',
      last_modified_at: p.last_modified_at || null,
      client_id: clientObj || p.client_id,
      profiles: clientObj ? {
        company_name: clientObj.company_name,
        full_name: clientObj.full_name,
        email: clientObj.email,
        phone: clientObj.phone
      } : null
    };
  });
}

router.get('/', authenticateToken, async (req, res) => {
  try {
    const ADMIN_ROLES = [
      'admin', 'superadmin', 'scheme_manager', 'certificate_officer',
      'accountant', 'inspector', 'audit_manager', 'food_tech_manager',
      'food_tech', 'support_manager'
    ];
    const isAdmin = req.userModelType === 'Admin' ||
      ADMIN_ROLES.includes(req.user?.role) ||
      (Array.isArray(req.user?.roles) && req.user.roles.some(r => ADMIN_ROLES.includes(r)));

    const page = parseInt(req.query.page, 10);
    const limit = parseInt(req.query.limit, 10);
    const isPaginated = (!isNaN(page) && page > 0) || (!isNaN(limit) && limit > 0) || req.query.paginated === 'true';

    const query = {};

    // 1. Role-based client restrictions
    if (!isAdmin) {
      // client_id may be stored as ObjectId or string due to Mixed type — query both forms
      const clientIds = [req.user._id, req.user._id?.toString?.()];
      if (req.user.parent_client_id) {
        clientIds.push(req.user.parent_client_id, req.user.parent_client_id?.toString?.());
      }
      const validClientIds = clientIds.map(id => {
        const idStr = id?.toString?.() || String(id || '');
        return mongoose.isValidObjectId(idStr) ? [new mongoose.Types.ObjectId(idStr), idStr] : [idStr];
      }).flat().filter(Boolean);

      query.client_id = { $in: [...new Set(validClientIds)] };
      if (req.query.site_id && req.query.site_id !== 'undefined' && req.query.site_id !== 'null' && req.query.site_id !== 'all') {
        const sId = String(req.query.site_id).trim();
        if (sId) {
          query.site_id = mongoose.isValidObjectId(sId)
            ? { $in: [new mongoose.Types.ObjectId(sId), sId] }
            : sId;
        }
      }
    } else {
      if (req.query.client_id && req.query.client_id !== 'undefined' && req.query.client_id !== 'null') {
        const cId = String(req.query.client_id).trim();
        if (cId) {
          query.client_id = mongoose.isValidObjectId(cId)
            ? { $in: [new mongoose.Types.ObjectId(cId), cId] }
            : cId;
        }
      }
      if (req.query.site_id && req.query.site_id !== 'undefined' && req.query.site_id !== 'null' && req.query.site_id !== 'all') {
        const sId = String(req.query.site_id).trim();
        if (sId) {
          query.site_id = mongoose.isValidObjectId(sId)
            ? { $in: [new mongoose.Types.ObjectId(sId), sId] }
            : sId;
        }
      }
    }

    // 2. Status filtering - normalize 'active' and 'approved'
    const statusParam = req.query.status ? String(req.query.status).trim().toLowerCase() : '';
    if (statusParam === 'active' || statusParam === 'approved') {
      query.status = { $in: ['active', 'approved'] };
    } else if (statusParam === 'inactive' || statusParam === 'rejected') {
      query.status = { $in: ['inactive', 'rejected'] };
    } else if (statusParam === 'pending') {
      query.status = 'pending';
    } else if (statusParam && statusParam !== 'all') {
      query.status = statusParam;
    } else if (!statusParam) {
      // Non-admins or unpaginated calls without all=true filter to active/approved certified products
      if (!isAdmin) {
        query.status = { $nin: ['inactive', 'rejected', 'Inactive', 'Rejected'] };
      } else if (!isPaginated && req.query.all !== 'true') {
        query.status = { $in: ['active', 'approved'] };
      }
      // If admin and paginated with empty status or 'all', allow all statuses
    }

    // 3. Search query across name, code, barcode, category, description, and company name
    const searchTerm = (req.query.search || req.query.q || '').trim();
    if (searchTerm) {
      const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escaped, 'i');

      const orConditions = [
        { name: searchRegex },
        { code: searchRegex },
        { barcode: searchRegex },
        { category: searchRegex },
        { description: searchRegex }
      ];

      try {
        const matchingUsers = await User.find(
          { $or: [{ company_name: searchRegex }, { full_name: searchRegex }, { email: searchRegex }] },
          '_id'
        ).limit(100).lean();
        if (matchingUsers.length > 0) {
          const uIds = matchingUsers.map(u => u._id);
          const uIdStrs = matchingUsers.map(u => u._id.toString());
          orConditions.push({ client_id: { $in: [...uIds, ...uIdStrs] } });
        }
      } catch (_) {}

      query.$or = orConditions;
    }

    // 4. Category filter
    if (req.query.category && req.query.category.trim()) {
      query.category = req.query.category.trim();
    }

    // Determine sort order: default to oldest-first / chronological ascending (created_at: 1, _id: 1)
    // so newly added products always stay at the bottom across all views, certificates, and exports
    let sortOptions = { created_at: 1, _id: 1 };
    const sortParam = (req.query.sort || req.query.order || '').toLowerCase().trim();
    if (sortParam === 'desc' || sortParam === 'newest') {
      sortOptions = { created_at: -1, _id: -1 };
    } else if (sortParam === 'asc' || sortParam === 'oldest') {
      sortOptions = { created_at: 1, _id: 1 };
    }

    // Branch A: Direct MongoDB Paginated Query (Fast DB-level pagination & count)
    if (isPaginated) {
      const currentPage = Math.max(1, !isNaN(page) && page > 0 ? page : 1);
      const pageSize = Math.max(1, Math.min(!isNaN(limit) && limit > 0 ? limit : 25, 200));

      const [total, rawProducts] = await Promise.all([
        Product.countDocuments(query),
        Product.find(query)
          .populate('site_id', 'name est_name trading_name address_1')
          .sort(sortOptions)
          .skip((currentPage - 1) * pageSize)
          .limit(pageSize)
          .lean()
      ]);

      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const responseData = await enrichProductsWithClients(rawProducts);

      return res.json({
        data: responseData,
        pagination: {
          page: currentPage,
          limit: pageSize,
          total,
          totalPages,
          hasPrevPage: currentPage > 1,
          hasNextPage: currentPage < totalPages
        }
      });
    }

    // Branch B: Unpaginated Query (Preserves legacy deduplication for certificate dropdowns & generators)
    let productQuery = Product.find(query)
      .populate('site_id', 'name est_name trading_name address_1')
      .sort(sortOptions);

    // Safety guard: if caller did not filter by client or site or pass all=true, cap at 100 to prevent event-loop freeze
    if (!query.client_id && !query.site_id && req.query.all !== 'true') {
      productQuery = productQuery.limit(100);
    }

    const products = await productQuery.lean();

    // Return all matching products without deduplication (allow same name and same code)
    const validProducts = products.filter(p => p.name && p.name.trim());
    const responseData = await enrichProductsWithClients(validProducts);
    return res.json({
      data: responseData,
      pagination: null
    });
  } catch (err) {
    console.error('Error in GET /api/products:', err);
    res.status(500).json({ error: err.message });
  }
});

// Cache for accountant filter dropdowns (companies and sites) to avoid querying collections on every pagination click
let cachedAccountantFilterOptions = null;
let cachedAccountantFilterOptionsTime = 0;

async function getAccountantFilterOptions(forceRefresh = false) {
  if (!forceRefresh && cachedAccountantFilterOptions && (Date.now() - cachedAccountantFilterOptionsTime < 300000)) {
    return cachedAccountantFilterOptions;
  }
  const [clientsList, sitesList] = await Promise.all([
    User.find({ role: 'client' }, 'company_name full_name').sort({ company_name: 1 }).lean(),
    Site.find({}, 'name client_id address city').sort({ name: 1 }).lean()
  ]);
  cachedAccountantFilterOptions = {
    companies: clientsList.map(c => ({ id: c._id.toString(), name: c.company_name || c.full_name || 'Unnamed Company' })),
    sites: sitesList.map(s => ({
      id: s._id.toString(),
      name: s.name || 'Main Facility',
      company_id: s.client_id ? s.client_id.toString() : null,
      city: s.city || ''
    }))
  };
  cachedAccountantFilterOptionsTime = Date.now();
  return cachedAccountantFilterOptions;
}

function isAccountantUserOnly(user, userModelType) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().trim();
  const roles = Array.isArray(user.roles) ? user.roles.map(r => String(r).toLowerCase().trim()) : [];
  return role === 'accountant' || roles.includes('accountant') || role === 'superadmin' || roles.includes('superadmin');
}

// GET /api/products/accountant-approved
// Dedicated high-visibility endpoint for Accountants & Admins to view newly added & approved products per company & site
router.get('/accountant-approved', authenticateToken, async (req, res) => {
  try {
    if (!isAccountantUserOnly(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Unauthorized: This page is restricted strictly to accountants.' });
    }

    const {
      invoiced_status = 'pending',
      client_id,
      site_id,
      search,
      period = 'today',
      startDate,
      endDate,
      page = 1,
      limit = 25
    } = req.query;

    const baseQuery = {
      status: { $in: ['approved', 'active'] }
    };

    // 1. Invoiced status filter
    if (invoiced_status === 'pending') {
      baseQuery.$and = baseQuery.$and || [];
      baseQuery.$and.push({
        $or: [
          { is_invoiced: false },
          { is_invoiced: { $exists: false } },
          { is_invoiced: null }
        ]
      });
    } else if (invoiced_status === 'invoiced' || invoiced_status === 'done') {
      baseQuery.is_invoiced = true;
    }

    // 2. Client / Company filter
    if (client_id && client_id !== 'all' && mongoose.isValidObjectId(client_id)) {
      baseQuery.client_id = new mongoose.Types.ObjectId(client_id);
    }

    // 3. Site filter
    if (site_id && site_id !== 'all' && mongoose.isValidObjectId(site_id)) {
      baseQuery.site_id = new mongoose.Types.ObjectId(site_id);
    }

    // 4. Date filtering & Feature Inception Cutoff
    // All legacy products added before this accountant tracking page was created (Oct 16, 2026) are strictly excluded.
    const ACCOUNTANT_FEATURE_LAUNCH_DATE = new Date('2026-10-16T00:00:00.000Z');

    let dateFilterStart = null;
    let dateFilterEnd = null;

    const now = new Date();
    if (period === 'today') {
      dateFilterStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      dateFilterEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    } else if (period === 'yesterday') {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      dateFilterStart = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0, 0);
      dateFilterEnd = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59, 999);
    } else if (period === 'this_week') {
      const day = now.getDay() || 7;
      const mon = new Date(now);
      mon.setDate(now.getDate() - day + 1);
      mon.setHours(0, 0, 0, 0);
      dateFilterStart = mon;
      dateFilterEnd = new Date();
    } else if (period === 'this_month') {
      dateFilterStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      dateFilterEnd = new Date();
    } else if (startDate || endDate) {
      if (startDate) {
        const s = new Date(startDate);
        s.setHours(0, 0, 0, 0);
        dateFilterStart = s;
      }
      if (endDate) {
        const e = new Date(endDate);
        e.setHours(23, 59, 59, 999);
        dateFilterEnd = e;
      }
    }

    // Always enforce that products must have been created on or after the accountant page inception
    const effectiveStart = dateFilterStart
      ? new Date(Math.max(dateFilterStart.getTime(), ACCOUNTANT_FEATURE_LAUNCH_DATE.getTime()))
      : ACCOUNTANT_FEATURE_LAUNCH_DATE;

    const dateSubQuery = { $gte: effectiveStart };
    if (dateFilterEnd) {
      dateSubQuery.$lte = dateFilterEnd;
    }

    baseQuery.created_at = dateSubQuery;

    // 5. Search filter (product name, barcode, code, or client company name)
    if (search && String(search).trim()) {
      const term = String(search).trim();
      const regex = new RegExp(term, 'i');

      const matchingUsers = await User.find({
        $or: [
          { company_name: regex },
          { full_name: regex },
          { email: regex }
        ]
      }, '_id').lean();
      const userIds = matchingUsers.map(u => u._id);

      const matchingSites = await Site.find({
        $or: [
          { name: regex },
          { address: regex },
          { city: regex }
        ]
      }, '_id').lean();
      const siteIds = matchingSites.map(s => s._id);

      const searchOr = [
        { name: regex },
        { code: regex },
        { barcode: regex },
        { category: regex }
      ];
      if (userIds.length > 0) searchOr.push({ client_id: { $in: userIds } });
      if (siteIds.length > 0) searchOr.push({ site_id: { $in: siteIds } });

      baseQuery.$and = baseQuery.$and || [];
      baseQuery.$and.push({ $or: searchOr });
    }

    // Pagination configuration
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = parseInt(limit, 10) === 0 ? 0 : Math.min(200, Math.max(1, parseInt(limit, 10) || 25));
    const skip = limitNum > 0 ? (pageNum - 1) * limitNum : 0;

    // High-level KPI Stats Query
    const statsQuery = { status: { $in: ['approved', 'active'] } };
    if (client_id && client_id !== 'all' && mongoose.isValidObjectId(client_id)) {
      statsQuery.client_id = new mongoose.Types.ObjectId(client_id);
    }
    if (site_id && site_id !== 'all' && mongoose.isValidObjectId(site_id)) {
      statsQuery.site_id = new mongoose.Types.ObjectId(site_id);
    }
    statsQuery.created_at = dateSubQuery;

    // Run matching count, paginated product query, KPI stats, and cached options concurrently
    const [totalMatching, products, kpiCounts, filterOptions] = await Promise.all([
      Product.countDocuments(baseQuery),
      (limitNum > 0
        ? Product.find(baseQuery).skip(skip).limit(limitNum)
        : Product.find(baseQuery)
      )
        .populate('client_id', 'company_name full_name email phone')
        .populate('site_id', 'name address city postal_code country')
        .populate('invoiced_by', 'full_name username email')
        .sort({ is_invoiced: 1, created_at: -1, updated_at: -1 })
        .lean(),
      Promise.all([
        Product.countDocuments({
          ...statsQuery,
          $or: [
            { is_invoiced: false },
            { is_invoiced: { $exists: false } },
            { is_invoiced: null }
          ]
        }),
        Product.countDocuments({
          ...statsQuery,
          is_invoiced: true
        })
      ]),
      getAccountantFilterOptions()
    ]);

    const [pendingCount, invoicedCount] = kpiCounts;

    return res.json({
      data: products,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalMatching,
        totalPages: limitNum > 0 ? Math.ceil(totalMatching / limitNum) : 1
      },
      stats: {
        pendingCount,
        invoicedCount,
        totalApproved: pendingCount + invoicedCount
      },
      filterOptions
    });
  } catch (err) {
    console.error('Error in GET /api/products/accountant-approved:', err);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/products/:id/toggle-invoiced
// Single product toggle invoiced / done
router.patch('/:id/toggle-invoiced', authenticateToken, async (req, res) => {
  try {
    if (!isAccountantUserOnly(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Unauthorized: Only accountants can update invoice status.' });
    }

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid product ID' });
    }

    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const newInvoiced = typeof req.body.is_invoiced === 'boolean'
      ? req.body.is_invoiced
      : !product.is_invoiced;

    const adminName = req.user.full_name || req.user.username || req.user.company_name || 'Accountant';

    product.is_invoiced = newInvoiced;
    if (newInvoiced) {
      product.invoiced_at = new Date();
      product.invoiced_by = req.user._id;
      product.invoiced_by_name = adminName;
      if (req.body.invoice_number !== undefined) product.invoice_number = String(req.body.invoice_number).trim();
      if (req.body.invoice_notes !== undefined) product.invoice_notes = String(req.body.invoice_notes).trim();
    } else {
      product.invoiced_at = null;
      product.invoiced_by = null;
      product.invoiced_by_name = '';
      product.invoice_number = '';
      product.invoice_notes = '';
    }
    product.updated_at = new Date();

    await product.save();

    const populated = await Product.findById(id)
      .populate('client_id', 'company_name full_name email phone')
      .populate('site_id', 'name address city postal_code country')
      .populate('invoiced_by', 'full_name username email')
      .lean();

    res.json({
      success: true,
      data: populated,
      message: newInvoiced ? 'Product marked as Invoiced / Done.' : 'Product reverted to Pending Invoice.'
    });
  } catch (err) {
    console.error('Error in PATCH /api/products/:id/toggle-invoiced:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/products/bulk-toggle-invoiced
// Bulk toggle multiple products as invoiced / done (e.g. for an entire site or selection)
router.post('/bulk-toggle-invoiced', authenticateToken, async (req, res) => {
  try {
    if (!isAccountantUserOnly(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Unauthorized: Only accountants can update invoice status.' });
    }

    const { product_ids, is_invoiced = true, invoice_number = '', invoice_notes = '' } = req.body;
    if (!Array.isArray(product_ids) || product_ids.length === 0) {
      return res.status(400).json({ error: 'Please provide a list of product IDs.' });
    }

    const validIds = product_ids.filter(id => mongoose.isValidObjectId(id));
    if (validIds.length === 0) {
      return res.status(400).json({ error: 'No valid product IDs provided.' });
    }

    const adminName = req.user.full_name || req.user.username || req.user.company_name || 'Accountant';

    const updatePayload = is_invoiced ? {
      is_invoiced: true,
      invoiced_at: new Date(),
      invoiced_by: req.user._id,
      invoiced_by_name: adminName,
      invoice_number: String(invoice_number).trim(),
      invoice_notes: String(invoice_notes).trim(),
      updated_at: new Date()
    } : {
      is_invoiced: false,
      invoiced_at: null,
      invoiced_by: null,
      invoiced_by_name: '',
      invoice_number: '',
      invoice_notes: '',
      updated_at: new Date()
    };

    const result = await Product.updateMany(
      { _id: { $in: validIds } },
      { $set: updatePayload }
    );

    res.json({
      success: true,
      updatedCount: result.modifiedCount,
      message: `Successfully updated ${result.modifiedCount} product(s) to ${is_invoiced ? 'Invoiced / Done' : 'Pending Invoice'}.`
    });
  } catch (err) {
    console.error('Error in POST /api/products/bulk-toggle-invoiced:', err);
    res.status(500).json({ error: err.message });
  }
});

// Direct Batch Product Creation (Admin / Superadmin)
router.post('/direct-batch', authenticateToken, async (req, res) => {
  try {
    const allowedRoles = ['admin', 'superadmin', 'food_tech_manager', 'food_tech', 'scheme_manager', 'certificate_officer', 'audit_manager'];
    const userRole = req.user.role;
    const userRoles = Array.isArray(req.user.roles) ? req.user.roles : [userRole].filter(Boolean);
    const hasAccess = req.userModelType === 'Admin' ||
      userRole === 'superadmin' ||
      userRoles.includes('superadmin') ||
      req.user.can_manage_products === true ||
      req.user.can_issue_direct_certificate === true ||
      userRoles.some(r => allowedRoles.includes(r));
    if (!hasAccess) {
      return res.status(403).json({ error: 'Unauthorized: Only admins and authorized staff can directly create products.' });
    }

    const { client_id, site_id, products, send_notification, notes } = req.body;

    if (!client_id) {
      return res.status(400).json({ error: 'Client / Company ID is required.' });
    }

    if (!mongoose.isValidObjectId(client_id)) {
      return res.status(400).json({ error: 'Invalid client company ID format.' });
    }

    if (site_id && !mongoose.isValidObjectId(site_id)) {
      return res.status(400).json({ error: 'Invalid facility site ID format.' });
    }

    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'At least one product is required.' });
    }

    const client = await User.findById(client_id).lean();
    if (!client) {
      return res.status(404).json({ error: 'Selected client company not found.' });
    }

    let site = null;
    if (site_id) {
      site = await Site.findById(site_id).lean();
    }

    const docsToInsert = products.map((p, index) => {
      const name = p.name ? p.name.trim() : '';
      if (!name) return null;

      const code = p.code && p.code.trim() ? p.code.trim() : '';
      const category = p.category && p.category.trim() ? p.category.trim() : 'General Food Products';
      const product_type = p.product_type && p.product_type.trim() ? p.product_type.trim() : 'Processed';
      const description = p.description ? p.description.trim() : '';
      const productNotes = p.notes ? p.notes.trim() : (notes || 'Directly registered by administrator');

      return {
        client_id,
        site_id: site_id || undefined,
        name,
        code,
        barcode: code,
        category,
        product_type,
        description,
        notes: productNotes,
        status: p.status || 'active',
        source: 'admin',
        application_type: p.application_type || req.body.application_type || 'Direct',
        created_by: req.user._id,
        created_by_name: req.user.full_name || req.user.company_name || req.user.email || 'Admin',
        created_at: new Date(),
        updated_at: new Date()
      };
    }).filter(Boolean);

    if (docsToInsert.length === 0) {
      return res.status(400).json({ error: 'Please specify at least one product with a valid name.' });
    }

    const created = await Product.insertMany(docsToInsert);

    // Optional Notification to client
    if (send_notification !== false) {
      const siteDisplay = site ? (site.name || site.est_name || 'facility site') : 'your facility site';
      await createNotification(
        client_id,
        'New Certified Products Added 📦',
        `${created.length} new product${created.length > 1 ? 's have' : ' has'} been directly registered and assigned to ${siteDisplay}.`,
        'success',
        '/products'
      );
    }

    res.status(201).json({
      success: true,
      message: `Successfully registered and assigned ${created.length} product(s).`,
      count: created.length,
      data: created
    });
  } catch (err) {
    console.error('Error in /api/products/direct-batch:', err);
    res.status(500).json({ error: err.message || 'Failed to directly create products.' });
  }
});

router.post('/', authenticateToken, async (req, res) => {
  try {
    const {
      name, description, category, site_id, ingredients,
      barcode, product_type, contact_name, contact_number, contact_email, subject, message
    } = req.body;

    const isAdmin = canUserManageProducts(req.user, req.userModelType) ||
      req.user.can_issue_direct_certificate === true;

    // If added by admin directly, create as active product
    if (isAdmin) {
      const product = new Product({
        client_id: req.body.client_id || req.user._id,
        name,
        description,
        category,
        site_id: site_id || undefined,
        ingredients,
        barcode: barcode || '',
        status: req.body.status || 'active',
        source: 'admin',
        application_type: req.body.application_type || 'Direct',
        created_by: req.user._id,
        created_by_name: req.user.full_name || req.user.company_name || req.user.email || 'Admin'
      });
      const data = await product.save();
      return res.status(201).json({ data });
    }

    // All add-on product requests from clients MUST go to the Add-on Request page ONLY
    // Eligibility gate: Add-on is only allowed for sites that completed their certification application
    {
      const companyIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
      const elig = await getAddOnEligibility(companyIds);
      const allowed = site_id ? elig.eligibleSiteIds.includes(String(site_id)) : elig.hasAnyEligible;
      if (!allowed) {
        return res.status(403).json({ error: ADDON_BLOCKED_MESSAGE, code: 'ADDON_NOT_ELIGIBLE' });
      }
    }

    const addOnApp = new AddOnApplication({
      client_id: req.user.parent_client_id || req.user._id,
      site_id: site_id || undefined,
      contact_name: contact_name || req.user.full_name || req.user.company_name || 'Client Contact',
      contact_email: contact_email || req.user.email || 'client@example.com',
      contact_phone: contact_number || req.user.phone || '',
      message: subject ? `Subject: ${subject}\n\n${message || ''}` : (message || ''),
      products: [{
        name,
        code: barcode || '',
        type: product_type === 'Change ingredient' ? 'Change ingredients' : (product_type || 'Add product')
      }],
      status: 'submitted',
      statusHistory: [{
        status: 'submitted',
        changedAt: new Date(),
        changedBy: req.user._id,
        note: `Product "${name}" requested from Products page.`
      }]
    });
    const savedAddOn = await addOnApp.save();
    emitAddOnUpdate(savedAddOn, 'created');

    const admins = await Admin.find({}).lean();
    for (const a of admins) {
      await createNotification(
        a._id,
        'New Add-on Application 📄',
        `${req.user.company_name || req.user.full_name} submitted a product addition request (${name}).`,
        'info',
        '/addon-applications'
      );
    }

    res.status(201).json({ data: savedAddOn, message: 'Product request submitted to Add-on Requests.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id/status', authenticateToken, async (req, res) => {
  try {
    if (!canUserManageProducts(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Only admins and authorized staff can change product status.' });
    }
    const { status, notes } = req.body;
    const data = await Product.findByIdAndUpdate(
      req.params.id, 
      { status, notes, updated_at: new Date() }, 
      { new: true }
    );
    if (!data) return res.status(404).json({ error: 'Product not found' });
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', authenticateToken, async (req, res) => {
  try {
    if (!canUserManageProducts(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Clients cannot modify certified products directly. Please submit an Add-on request.' });
    }
    const adminName = req.user.full_name || req.user.company_name || req.user.email || 'Admin';
    const updatePayload = {
      ...req.body,
      last_modified_by: req.user._id,
      last_modified_by_name: adminName,
      last_modified_at: new Date(),
      updated_at: new Date()
    };
    const data = await Product.findByIdAndUpdate(req.params.id, updatePayload, { new: true });
    if (!data) return res.status(404).json({ error: 'Product not found' });
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    if (!canUserManageProducts(req.user, req.userModelType)) {
      return res.status(403).json({ error: 'Clients cannot delete certified products directly. Please submit an Add-on removal request.' });
    }
    const result = await Product.findByIdAndDelete(req.params.id);
    if (!result) return res.status(404).json({ error: 'Product not found' });
    res.json({ message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Direct PDF download endpoint for Product Approval Form
router.post('/approval-form/download-pdf', authenticateToken, async (req, res) => {
  try {
    const { formData, product, company } = req.body;
    const productName = formData?.product_name || product?.name || 'Product';
    const cleanFileName = `HFA_Product_Approval_Form_${String(productName).replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;

    const pdfBuffer = await generateProductApprovalPdfBuffer({ formData, product, company });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${cleanFileName}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating product approval PDF:', err);
    res.status(500).json({ error: 'Failed to generate PDF: ' + err.message });
  }
});

export default router;