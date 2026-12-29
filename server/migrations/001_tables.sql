-- Tables. Amounts are whole minor units (cents, yen, fils) in bigint; nothing is a float.
-- Every key starts with tenant_id, so a row can only ever refer to rows of its own tenant.

CREATE DOMAIN currency_code AS text CHECK (VALUE IN ('USD', 'EUR', 'GBP', 'JPY', 'INR', 'KWD'));

CREATE TABLE tenants (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  invoice_prefix text NOT NULL,
  reporting_currency currency_code NOT NULL,
  now timestamptz NOT NULL,
  seq bigint NOT NULL,
  version bigint NOT NULL,
  next_id bigint NOT NULL,
  next_invoice bigint NOT NULL,
  next_credit_note bigint NOT NULL,
  autopilot boolean NOT NULL,
  traffic_at timestamptz NOT NULL,
  processor_secret text NOT NULL,
  webhook_secret text NOT NULL,
  webhook_mode text NOT NULL,
  webhook_url text NOT NULL,
  duplicate_events bigint NOT NULL,
  duplicate_webhooks bigint NOT NULL,
  refused_webhooks bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  CHECK (tenant_id = id)
);

CREATE TABLE meters (
  tenant_id text NOT NULL,
  id text NOT NULL,
  key text NOT NULL,
  name text NOT NULL,
  unit text NOT NULL,
  aggregation text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key),
  CHECK (aggregation IN ('sum', 'max', 'unique'))
);

CREATE TABLE plans (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  tagline text NOT NULL,
  currency currency_code NOT NULL,
  current_version_id text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE plan_versions (
  tenant_id text NOT NULL,
  id text NOT NULL,
  plan_id text NOT NULL,
  version bigint NOT NULL,
  rounding text NOT NULL,
  components jsonb NOT NULL,
  published_at timestamptz NOT NULL,
  note text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, plan_id, version),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES plans (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (rounding IN ('half-even', 'half-up', 'up', 'down'))
);

CREATE TABLE customers (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  contact text NOT NULL,
  email text NOT NULL,
  address jsonb NOT NULL,
  currency currency_code NOT NULL,
  tax_name text NOT NULL,
  tax_rate numeric NOT NULL,
  test_method text NOT NULL,
  balance bigint NOT NULL,
  traffic jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK (balance >= 0),
  CHECK (tax_rate >= 0)
);

CREATE TABLE subscriptions (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  status text NOT NULL,
  anchor_day bigint NOT NULL,
  started_at timestamptz NOT NULL,
  plan_phases jsonb NOT NULL,
  seat_phases jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, customer_id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (anchor_day BETWEEN 1 AND 31)
);

CREATE TABLE periods (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  "start" timestamptz NOT NULL,
  "end" timestamptz NOT NULL,
  status text NOT NULL,
  billed_net bigint NOT NULL,
  cutoff_seq bigint NOT NULL,
  dirty boolean NOT NULL,
  invoice_id text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, customer_id, "start"),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK ("start" < "end"),
  CHECK (status IN ('open', 'draft', 'closed', 'waived'))
);

CREATE TABLE usage_events (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  meter_id text NOT NULL,
  ts timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  seq bigint NOT NULL,
  quantity bigint NOT NULL,
  subject text NOT NULL,
  timing text NOT NULL,
  voided_seq bigint,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, meter_id) REFERENCES meters (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (quantity > 0)
);

CREATE TABLE usage_windows (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  meter_id text NOT NULL,
  "hour" timestamptz NOT NULL,
  "value" bigint NOT NULL,
  events bigint NOT NULL,
  subjects jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, customer_id, meter_id, "hour"),
  CHECK ("value" >= 0)
);

CREATE TABLE rejections (
  tenant_id text NOT NULL,
  id text NOT NULL,
  event_id text NOT NULL,
  reason text NOT NULL,
  "at" timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE invoices (
  tenant_id text NOT NULL,
  id text NOT NULL,
  number text NOT NULL,
  customer_id text NOT NULL,
  currency currency_code NOT NULL,
  status text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  plan_name text NOT NULL,
  bill_to jsonb NOT NULL,
  issued_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  subtotal bigint NOT NULL,
  credits_applied bigint NOT NULL,
  tax_name text NOT NULL,
  tax_rate numeric NOT NULL,
  tax bigint NOT NULL,
  total bigint NOT NULL,
  balance_applied bigint NOT NULL,
  seal text NOT NULL,
  amount_paid bigint NOT NULL,
  amount_credited bigint NOT NULL,
  credits_restored bigint NOT NULL,
  paid_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (status IN ('open', 'paid', 'uncollectible', 'void')),
  CHECK (total = subtotal - credits_applied + tax),
  CHECK (balance_applied + amount_paid + amount_credited <= total)
);

CREATE TABLE invoice_lines (
  tenant_id text NOT NULL,
  id text NOT NULL,
  invoice_id text NOT NULL,
  "position" bigint NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  detail text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  meter_id text,
  plan_version_id text,
  component_id text,
  quantity bigint NOT NULL,
  amount bigint NOT NULL,
  steps jsonb NOT NULL,
  after_seq bigint NOT NULL,
  cutoff_seq bigint NOT NULL,
  correction_id text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, invoice_id, "position"),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE corrections (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  period_id text NOT NULL,
  "at" timestamptz NOT NULL,
  before_net bigint NOT NULL,
  after_net bigint NOT NULL,
  events bigint NOT NULL,
  invoice_id text,
  credit_note_id text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES periods (tenant_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE credit_notes (
  tenant_id text NOT NULL,
  id text NOT NULL,
  number text NOT NULL,
  invoice_id text NOT NULL,
  customer_id text NOT NULL,
  currency currency_code NOT NULL,
  issued_at timestamptz NOT NULL,
  issued_by text NOT NULL,
  reason text NOT NULL,
  net bigint NOT NULL,
  credits_restored bigint NOT NULL,
  tax bigint NOT NULL,
  total bigint NOT NULL,
  to_invoice bigint NOT NULL,
  to_balance bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (net > 0),
  CHECK (total = net - credits_restored + tax),
  CHECK (total = to_invoice + to_balance)
);

CREATE TABLE credit_grants (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  kind text NOT NULL,
  source text NOT NULL,
  amount bigint NOT NULL,
  remaining bigint NOT NULL,
  effective_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  expired bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (remaining >= 0 AND expired >= 0)
);

CREATE TABLE credit_burns (
  tenant_id text NOT NULL,
  id text NOT NULL,
  grant_id text NOT NULL,
  customer_id text NOT NULL,
  invoice_id text NOT NULL,
  amount bigint NOT NULL,
  "position" bigint NOT NULL,
  "at" timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES credit_grants (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (amount > 0)
);

CREATE TABLE payment_attempts (
  tenant_id text NOT NULL,
  id text NOT NULL,
  invoice_id text NOT NULL,
  customer_id text NOT NULL,
  number bigint NOT NULL,
  amount bigint NOT NULL,
  currency currency_code NOT NULL,
  status text NOT NULL,
  code text NOT NULL,
  "trigger" text NOT NULL,
  created_at timestamptz NOT NULL,
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, invoice_id, number),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (amount > 0),
  CHECK (status IN ('pending', 'succeeded', 'failed'))
);

CREATE TABLE processor_charges (
  tenant_id text NOT NULL,
  id text NOT NULL,
  amount bigint NOT NULL,
  currency currency_code NOT NULL,
  outcome text NOT NULL,
  code text NOT NULL,
  "at" timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE processor_events (
  tenant_id text NOT NULL,
  id text NOT NULL,
  type text NOT NULL,
  attempt_id text NOT NULL,
  body text NOT NULL,
  signature text NOT NULL,
  received_at timestamptz NOT NULL,
  outcome text NOT NULL,
  copies bigint NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE dunning (
  tenant_id text NOT NULL,
  id text NOT NULL,
  invoice_id text NOT NULL,
  customer_id text NOT NULL,
  status text NOT NULL,
  retries bigint NOT NULL,
  started_at timestamptz NOT NULL,
  next_at timestamptz,
  ended_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE messages (
  tenant_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  invoice_id text,
  "at" timestamptz NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE journal_entries (
  tenant_id text NOT NULL,
  id text NOT NULL,
  "at" timestamptz NOT NULL,
  kind text NOT NULL,
  ref text NOT NULL,
  memo text NOT NULL,
  customer_id text NOT NULL,
  currency currency_code NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE postings (
  tenant_id text NOT NULL,
  id text NOT NULL,
  entry_id text NOT NULL,
  account text NOT NULL,
  currency currency_code NOT NULL,
  amount bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, entry_id, account),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (amount <> 0)
);

CREATE TABLE deliveries (
  tenant_id text NOT NULL,
  id text NOT NULL,
  type text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL,
  status text NOT NULL,
  attempts jsonb NOT NULL,
  next_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE audits (
  tenant_id text NOT NULL,
  id text NOT NULL,
  "at" timestamptz NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  ref text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX usage_events_by_time ON usage_events (tenant_id, customer_id, meter_id, ts);
CREATE INDEX invoices_by_customer ON invoices (tenant_id, customer_id);
CREATE INDEX postings_by_account ON postings (tenant_id, account, currency);
CREATE INDEX deliveries_due ON deliveries (tenant_id, next_at) WHERE status = 'pending';
