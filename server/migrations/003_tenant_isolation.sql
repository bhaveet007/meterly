-- The application works as meterly_app, which can only see the tenant named in
-- the current transaction and has no right to delete anything.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'meterly_app') THEN
    CREATE ROLE meterly_app NOLOGIN;
  END IF;
END $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenants', 'meters', 'plans', 'customers', 'subscriptions', 'periods', 'usage_events', 'usage_windows',
    'invoices', 'corrections', 'credit_grants', 'payment_attempts', 'processor_events', 'dunning', 'deliveries',
    'plan_versions', 'rejections', 'invoice_lines', 'credit_notes', 'credit_burns', 'processor_charges', 'messages',
    'journal_entries', 'postings', 'audits'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY own_tenant ON %I USING (tenant_id = current_setting(''meterly.tenant'', true)) WITH CHECK (tenant_id = current_setting(''meterly.tenant'', true))', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO meterly_app', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'tenants', 'meters', 'plans', 'customers', 'subscriptions', 'periods', 'usage_events', 'usage_windows',
    'invoices', 'corrections', 'credit_grants', 'payment_attempts', 'processor_events', 'dunning', 'deliveries'
  ] LOOP
    EXECUTE format('GRANT UPDATE ON %I TO meterly_app', t);
  END LOOP;
END $$;
