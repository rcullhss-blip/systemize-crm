-- Systemize Solutions CRM — Full Database Schema
-- PostgreSQL 14+

-- Introducer accounts
CREATE TABLE IF NOT EXISTS introducers (
  introducer_id SERIAL PRIMARY KEY,
  company_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_email TEXT UNIQUE NOT NULL,
  phone TEXT,
  payment_terms_days INTEGER DEFAULT 30,
  fee_per_case NUMERIC(10,2) DEFAULT NULL,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- All user accounts (staff and introducers)
CREATE TABLE IF NOT EXISTS users (
  user_id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('introducer', 'handler', 'senior_handler', 'admin')),
  introducer_id INTEGER REFERENCES introducers(introducer_id),
  full_name TEXT NOT NULL,
  active BOOLEAN DEFAULT TRUE,
  last_login TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  created_by INTEGER REFERENCES users(user_id)
);

-- Solicitor firm registry (referenced by cases — must come before cases)
CREATE TABLE IF NOT EXISTS solicitor_firms (
  firm_id SERIAL PRIMARY KEY,
  firm_name TEXT NOT NULL,
  contact_name TEXT,
  contact_email TEXT NOT NULL,
  dispatch_mode TEXT DEFAULT 'secure_link' CHECK (dispatch_mode IN ('secure_link', 'api_push')),
  api_endpoint TEXT,
  api_key_encrypted TEXT,
  auto_assign_london BOOLEAN DEFAULT FALSE,
  link_expiry_days INTEGER DEFAULT 7,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Core case records
CREATE TABLE IF NOT EXISTS cases (
  case_id SERIAL PRIMARY KEY,
  reference TEXT UNIQUE NOT NULL,
  introducer_id INTEGER NOT NULL REFERENCES introducers(introducer_id),

  -- Client details
  client_name TEXT NOT NULL,
  client_address_line1 TEXT NOT NULL,
  client_address_line2 TEXT,
  client_town TEXT NOT NULL,
  client_county TEXT,
  client_postcode TEXT NOT NULL,
  client_phone TEXT,
  client_email TEXT,
  client_ni_encrypted TEXT,
  client_dob_encrypted TEXT,
  client_preferred_contact TEXT,
  vulnerability_notes TEXT,
  vulnerability_flag BOOLEAN DEFAULT FALSE,

  -- Property details
  landlord_name TEXT NOT NULL,
  property_type TEXT,
  bedrooms TEXT,
  floor_level TEXT,
  tenancy_start DATE,
  current_tenant BOOLEAN DEFAULT TRUE,
  rent_arrears BOOLEAN,
  rent_arrears_notes TEXT,
  previous_complaints BOOLEAN,
  first_complaint_date DATE,
  landlord_inspected TEXT CHECK (landlord_inspected IN ('yes', 'no', 'unknown')),
  landlord_inspection_date DATE,

  -- Workflow
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN (
    'submitted', 'awaiting_review', 'more_info_required', 'accepted',
    'rejected', 'pending_fraud_review', 'sent_to_triage', 'survey_completed',
    'cfa_sent', 'retained', 'sent_to_solicitor', 'with_solicitor', 'signed_up', 'paid', 'clawback'
  )),
  assigned_handler_id INTEGER REFERENCES users(user_id),
  firm_id INTEGER REFERENCES solicitor_firms(firm_id),
  fraud_flag BOOLEAN DEFAULT FALSE,
  fraud_reviewed BOOLEAN DEFAULT FALSE,
  sla_deadline TIMESTAMPTZ,

  -- SEP triage
  sep_triage_reference TEXT,
  sep_triage_stage TEXT,
  sep_instructed_at TIMESTAMPTZ,
  sep_report_received_at TIMESTAMPTZ,

  -- Pack completeness flags
  id_script_agreed BOOLEAN DEFAULT FALSE,

  -- CFA tracking
  cfa_sent_at TIMESTAMPTZ DEFAULT NULL,
  cfa_sent_by INTEGER REFERENCES users(user_id),

  submitted_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Uploaded documents and photos
CREATE TABLE IF NOT EXISTS case_documents (
  document_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  document_type TEXT NOT NULL CHECK (document_type IN (
    'photo', 'video', 'complaint_correspondence', 'tenancy_agreement',
    'rent_statement', 'medical_evidence', 'existing_surveyor_report',
    'claim_questionnaire', 'proof_of_identity', 'proof_of_address',
    'ni_confirmation', 'id_script_confirmation', 'cfa', 'other'
  )),
  original_filename TEXT NOT NULL,
  stored_filename TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size_bytes INTEGER,
  mime_type TEXT,
  phash TEXT,
  virus_scanned BOOLEAN DEFAULT FALSE,
  virus_scan_result TEXT,
  uploaded_by INTEGER REFERENCES users(user_id),
  uploaded_at TIMESTAMPTZ DEFAULT NOW()
);

-- Case status change history
CREATE TABLE IF NOT EXISTS case_status_history (
  event_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  changed_by INTEGER REFERENCES users(user_id),
  changed_at TIMESTAMPTZ DEFAULT NOW(),
  notes TEXT,
  rejection_reason TEXT
);

-- Internal staff notes
CREATE TABLE IF NOT EXISTS case_notes (
  note_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  author_id INTEGER NOT NULL REFERENCES users(user_id),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Messages between staff and introducers
CREATE TABLE IF NOT EXISTS case_messages (
  message_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  sender_id INTEGER NOT NULL REFERENCES users(user_id),
  message_text TEXT NOT NULL,
  read_by_introducer BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Room-by-room disrepair details
CREATE TABLE IF NOT EXISTS case_disrepair (
  disrepair_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  room TEXT NOT NULL,
  categories TEXT[],
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Triage report records
CREATE TABLE IF NOT EXISTS triage_reports (
  report_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  sep_triage_reference TEXT NOT NULL,
  instructed_at TIMESTAMPTZ,
  report_received_at TIMESTAMPTZ,
  docx_path TEXT,
  pdf_path TEXT,
  conversion_status TEXT DEFAULT 'pending' CHECK (conversion_status IN ('pending', 'complete', 'failed')),
  conversion_attempted_at TIMESTAMPTZ,
  conversion_error TEXT,
  outcome TEXT,
  cost_band TEXT,
  total_estimated_cost INTEGER
);

-- Solicitor dispatch events
CREATE TABLE IF NOT EXISTS dispatch_events (
  dispatch_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  firm_id INTEGER NOT NULL REFERENCES solicitor_firms(firm_id),
  dispatch_mode TEXT NOT NULL CHECK (dispatch_mode IN ('secure_link', 'api_push')),
  pack_token TEXT UNIQUE,
  pack_file_path TEXT,
  pack_expires_at TIMESTAMPTZ,
  pack_downloaded_at TIMESTAMPTZ,
  api_response_code INTEGER,
  dispatched_at TIMESTAMPTZ DEFAULT NOW(),
  dispatched_by INTEGER REFERENCES users(user_id),
  status TEXT DEFAULT 'sent' CHECK (status IN ('sent', 'downloaded', 'failed', 'expired', 'revoked')),
  retry_count INTEGER DEFAULT 0,
  last_error TEXT
);

-- Pack download access log
CREATE TABLE IF NOT EXISTS pack_access_log (
  log_id SERIAL PRIMARY KEY,
  dispatch_id INTEGER REFERENCES dispatch_events(dispatch_id),
  ip_address TEXT,
  user_agent TEXT,
  token_suffix TEXT,
  accessed_at TIMESTAMPTZ DEFAULT NOW(),
  result TEXT CHECK (result IN ('success', 'expired', 'not_found', 'revoked'))
);

-- Introducer payment records
CREATE TABLE IF NOT EXISTS payments (
  payment_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  introducer_id INTEGER NOT NULL REFERENCES introducers(introducer_id),
  fee_amount NUMERIC(10,2),
  due_date DATE,
  paid_date DATE,
  payment_method TEXT,
  clawback_end_date DATE,
  clawback_flag BOOLEAN DEFAULT FALSE,
  clawback_notes TEXT,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'due', 'paid', 'clawback', 'disputed')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  created_by INTEGER REFERENCES users(user_id)
);

-- Fraud flags
CREATE TABLE IF NOT EXISTS fraud_flags (
  flag_id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(case_id),
  flag_type TEXT NOT NULL CHECK (flag_type IN ('ni_match', 'name_postcode_match', 'name_fuzzy_match', 'phash_match')),
  matched_case_id INTEGER REFERENCES cases(case_id),
  matched_document_id INTEGER REFERENCES case_documents(document_id),
  raised_at TIMESTAMPTZ DEFAULT NOW(),
  reviewed_by INTEGER REFERENCES users(user_id),
  reviewed_at TIMESTAMPTZ,
  outcome TEXT CHECK (outcome IN ('false_positive', 'confirmed_fraud'))
);

-- SEP webhook retry queue
CREATE TABLE IF NOT EXISTS webhook_retries (
  retry_id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  case_id INTEGER REFERENCES cases(case_id),
  payload JSONB NOT NULL,
  endpoint_url TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_attempt_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ,
  resolved BOOLEAN DEFAULT FALSE,
  failed BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Immutable audit log (application DB user must have INSERT only)
CREATE TABLE IF NOT EXISTS audit_log (
  log_id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  case_id INTEGER,
  user_id INTEGER,
  description TEXT NOT NULL,
  ip_address TEXT,
  metadata JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Staff activity log
CREATE TABLE IF NOT EXISTS staff_activity_log (
  activity_id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(user_id),
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id INTEGER,
  ip_address TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Case draft saves (for auto-save during submission)
CREATE TABLE IF NOT EXISTS case_drafts (
  draft_id SERIAL PRIMARY KEY,
  introducer_id INTEGER NOT NULL REFERENCES introducers(introducer_id),
  draft_data JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- In-portal notifications
CREATE TABLE IF NOT EXISTS notifications (
  notification_id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(user_id),
  case_id INTEGER REFERENCES cases(case_id),
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_cases_introducer_id ON cases(introducer_id);
CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status);
CREATE INDEX IF NOT EXISTS idx_cases_assigned_handler ON cases(assigned_handler_id);
CREATE INDEX IF NOT EXISTS idx_cases_firm_id ON cases(firm_id);
CREATE INDEX IF NOT EXISTS idx_cases_fraud_flag ON cases(fraud_flag);
CREATE INDEX IF NOT EXISTS idx_case_documents_case_id ON case_documents(case_id);
CREATE INDEX IF NOT EXISTS idx_case_documents_phash ON case_documents(phash) WHERE phash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_case_status_history_case_id ON case_status_history(case_id);
CREATE INDEX IF NOT EXISTS idx_case_notes_case_id ON case_notes(case_id);
CREATE INDEX IF NOT EXISTS idx_case_messages_case_id ON case_messages(case_id);
CREATE INDEX IF NOT EXISTS idx_triage_reports_case_id ON triage_reports(case_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_events_case_id ON dispatch_events(case_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_events_token ON dispatch_events(pack_token) WHERE pack_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_introducer_id ON payments(introducer_id);
CREATE INDEX IF NOT EXISTS idx_fraud_flags_case_id ON fraud_flags(case_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_case_id ON audit_log(case_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_user_id ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id, read);
