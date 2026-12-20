import mongoose from 'mongoose';

const applicationLogsheetSchema = new mongoose.Schema({
  // Source discriminator: 'application' (main cert flow), 'addon_application', 'initial_product_application', 'direct', or 'kfc' (KFC logsheet)
  source_type: { type: String, enum: ['application', 'addon_application', 'initial_product_application', 'direct', 'kfc'], default: 'application' },
  // Specific Logsheet Sub-Type for Direct & Application Flows:
  logsheet_type: { 
    type: String, 
    enum: ['application', 'initial_product', 'addon', 'extension', 'surveillance', 'kfc'], 
    default: 'application' 
  },
  is_kfc: { type: Boolean, default: false },
  kfc_franchise_name: { type: String, default: '' },
  kfc_request_ids: [{ type: String }],
  direct_ref: String, // e.g. DL-2026-XXXX for direct logsheets
  logsheet_number: { type: String, index: true }, // Formal logsheet identifier e.g. LOG-XXXX
  legacy_id: { type: String, index: true },
  certificate_standard: String, // GSO MEAT, GSO NON MEAT, SMIIC, HFA SCHEME, COSMETICS
  certificate_type: String,
  suggested_certificate_type: String,
  scope: String,
  
  // Extension Logsheet Specific Fields
  existing_certificate_number: String,
  extension_duration_type: String, // '30_days', '60_days', '90_days', '180_days', 'custom'
  extension_days: Number,
  extension_reason: String,
  extended_expiry_date: Date,
  
  // Add-on Logsheet Specific Fields
  addon_type: String, // 'New Products', 'New Production Line', 'Site Addition', 'Scope Amendment'
  raw_materials_approved: String, // 'Yes', 'No', 'N/A'
  cross_contamination_risk: String, // 'None', 'Low', 'Medium', 'High'
  
  // Initial Product Specific Fields
  formulation_checked: String, // 'Yes', 'No'
  lab_test_required: String, // 'Yes', 'No'
  initial_approval_stage: String, // 'Stage 1 - Desk Review', 'Stage 2 - Sample Testing', 'Stage 3 - Production Trial'
  decision_type: String,

  products_list: [{
    name: String,
    code: String,
    category: String,
    barcode: String,
    product_type: String,
    ingredients: String,
    e_numbers: String,
    halal_status: String,
    supplier: String,
    request_id: String
  }],
  // For main certification flow logsheets
  application_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Application' },
  // For add-on application logsheets (source_type = 'addon_application')
  addon_application_id: { type: mongoose.Schema.Types.ObjectId, ref: 'AddOnApplication' },
  // For initial product application logsheets (source_type = 'initial_product_application')
  initial_product_application_id: { type: mongoose.Schema.Types.ObjectId, ref: 'InitialProductApplication' },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  site_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Site' },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  
  // Tab 1: Company Details
  site_name: String,
  company_name: String,
  company_address: String,
  manufacturing_address: String,
  contact_person: String,
  contact_email: String,
  issue_date: Date,
  expiry_date: Date,
  nature_of_business: String,
  product_category: String,
  product_name: String,
  product_code: String,
  current_cycle_start: Date,
  original_cycle_start: Date,
  next_surveillance_due_date: Date,
  document_url: String, // from File upload
  document_urls: [{ name: String, url: String, uploaded_at: { type: Date, default: Date.now } }],
  audit_reports: [{ name: String, url: String, uploaded_at: { type: Date, default: Date.now } }],
  nc_reports_files: [{ name: String, url: String, uploaded_at: { type: Date, default: Date.now } }],

  // Tab 2: Review of Application
  audit_type: String,
  audit_date: Date,
  auditors: String,
  ncs_close: String,
  docs_satisfactory: String,
  pork_free_statement: String,
  reviewed_by: String,
  reviewer_name: String,
  review_date: Date,

  // Tab 3: Certificate Status
  annual_certificate: { type: String, enum: ['Yes', 'No'] },
  batch_certificate: { type: String, enum: ['Yes', 'No'] },
  new_products_only: { type: String, enum: ['Yes', 'No'] },
  new_site_line: { type: String, enum: ['Yes', 'No'] },
  new_client: { type: String, enum: ['Yes', 'No'] },
  agreement_signed: { type: String, enum: ['Yes', 'No'] },
  status_date: Date,

  // Tab 4: Comment
  comment: { type: String, default: '' },
  
  confirmed: { type: Boolean, default: false },
  is_seed: { type: Boolean, default: false },

  status: { 
    type: String, 
    enum: ['Waiting for Signature', 'Signed', 'Completed', 'Waiting For Certificate', 'Done', 'done'], 
    default: 'Waiting for Signature' 
  },

  // Role Signatures
  mufti_signature: String,
  mufti_sign_name: String,
  mufti_sign_date: Date,

  ceo_signature: String,
  ceo_sign_name: String,
  ceo_sign_date: Date,

  manager_signature: String,
  manager_sign_name: String,
  manager_sign_date: Date,

  mufti2_signature: String,
  mufti2_sign_name: String,
  mufti2_sign_date: Date,

  // Status and done tracking
  previous_status: { type: String, default: null },
  marked_done_at: { type: Date, default: null },
  marked_done_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  restored_at: { type: Date, default: null },
  restored_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },

  created_at: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now }
}, { versionKey: false });

applicationLogsheetSchema.pre('save', function(next) {
  this.updated_at = Date.now();
  if (!this.logsheet_number) {
    if (this.direct_ref) {
      this.logsheet_number = this.direct_ref;
    } else if (this.legacy_id) {
      const cleanLegacy = String(this.legacy_id).trim();
      this.logsheet_number = cleanLegacy.toUpperCase().startsWith('LOG-') ? cleanLegacy : `LOG-${cleanLegacy}`;
    } else if (this._id) {
      this.logsheet_number = `LOG-${String(this._id).slice(-6).toUpperCase()}`;
    }
  }
  if (!this.direct_ref && this.logsheet_number) {
    this.direct_ref = this.logsheet_number;
  }
  next();
});

// Performance Indexes for fast listing, filtering, and sorting
applicationLogsheetSchema.index({ status: 1 });
applicationLogsheetSchema.index({ created_at: -1 });
applicationLogsheetSchema.index({ createdAt: -1 });
applicationLogsheetSchema.index({ status: 1, created_at: -1 });
applicationLogsheetSchema.index({ status: 1, createdAt: -1 });
applicationLogsheetSchema.index({ application_id: 1 });
applicationLogsheetSchema.index({ addon_application_id: 1 });
applicationLogsheetSchema.index({ initial_product_application_id: 1 });
applicationLogsheetSchema.index({ client_id: 1 });
applicationLogsheetSchema.index({ client_id: 1, created_at: -1 });
applicationLogsheetSchema.index({ site_id: 1 });
applicationLogsheetSchema.index({ source_type: 1 });
applicationLogsheetSchema.index({ source_type: 1, logsheet_type: 1 });
applicationLogsheetSchema.index({ source_type: 1, created_at: -1 });
applicationLogsheetSchema.index({ direct_ref: 1 });
applicationLogsheetSchema.index({ logsheet_number: 1 });

export default mongoose.model('ApplicationLogsheet', applicationLogsheetSchema);
