-- Balanced Life: Multi-Currency Domiciliary Account Support & Confirmed International Pricing
-- Non-destructive migration:
--   1. Distinguishes foreign-currency domiciliary accounts ('domiciliary') from domestic US/UK accounts ('us_domestic' / 'uk_domestic').
--   2. Reuses the existing Access Bank NGN (1996043204), USD (2002256283), and GBP (2002391667) accounts in place without creating duplicates.
--   3. Updates USD price to 500 cents ($5.00) and GBP price to 400 pence (£4.00) while retaining NGN at 350000 kobo (₦3,500).
--   4. Enables the verified USD & GBP domiciliary accounts in environments where live bank transfer payments are already active.

ALTER TABLE public.bank_accounts
  ADD COLUMN IF NOT EXISTS account_rail text NOT NULL DEFAULT ''
    CHECK (account_rail IN ('', 'ng_local', 'domiciliary', 'us_domestic', 'uk_domestic'));

-- Classify existing accounts accurately without fabricating any routing/SWIFT codes
UPDATE public.bank_accounts
SET account_rail = 'ng_local',
    account_type = CASE WHEN trim(account_type) = '' THEN 'Nigerian Local Bank Account' ELSE account_type END
WHERE country = 'NG' AND currency = 'NGN' AND account_rail = '';

UPDATE public.bank_accounts
SET account_rail = CASE
      WHEN trim(routing_number) <> '' THEN 'us_domestic'
      WHEN lower(bank_name) LIKE '%access bank%' OR lower(account_type) LIKE '%domiciliary%' THEN 'domiciliary'
      ELSE 'us_domestic'
    END,
    account_type = CASE
      WHEN trim(account_type) = '' AND (trim(routing_number) = '' AND lower(bank_name) LIKE '%access bank%')
        THEN 'USD Domiciliary Account'
      ELSE account_type
    END
WHERE country = 'US' AND currency = 'USD' AND account_rail = '';

UPDATE public.bank_accounts
SET account_rail = CASE
      WHEN trim(sort_code) <> '' THEN 'uk_domestic'
      WHEN lower(bank_name) LIKE '%access bank%' OR lower(account_type) LIKE '%domiciliary%' THEN 'domiciliary'
      ELSE 'uk_domestic'
    END,
    account_type = CASE
      WHEN trim(account_type) = '' AND (trim(sort_code) = '' AND lower(bank_name) LIKE '%access bank%')
        THEN 'GBP Domiciliary Account'
      ELSE account_type
    END
WHERE country = 'GB' AND currency = 'GBP' AND account_rail = '';

-- Update verified Access Bank USD & GBP domiciliary account instructions & defaults (reusing existing rows, never duplicating)
UPDATE public.bank_accounts
SET is_default = true,
    instructions = CASE
      WHEN trim(instructions) = '' OR instructions = 'Disabled until international USD pricing is approved.'
        THEN 'Transfer $5.00 (USD) to this Access Bank USD Domiciliary Account, then send your payment receipt on WhatsApp for verification. If your sending bank requests additional wire or correspondent details, message our WhatsApp support before transferring.'
      ELSE instructions
    END,
    updated_at = NOW()
WHERE country = 'US' AND currency = 'USD' AND account_number = '2002256283';

UPDATE public.bank_accounts
SET is_default = true,
    instructions = CASE
      WHEN trim(instructions) = '' OR instructions = 'Disabled until international GBP pricing is approved.'
        THEN 'Transfer £4.00 (GBP) to this Access Bank GBP Domiciliary Account, then send your payment receipt on WhatsApp for verification. If your sending bank requests additional wire or correspondent details, message our WhatsApp support before transferring.'
      ELSE instructions
    END,
    updated_at = NOW()
WHERE country = 'GB' AND currency = 'GBP' AND account_number = '2002391667';

-- Update immutability trigger on referenced bank accounts to also protect account_rail
CREATE OR REPLACE FUNCTION public.protect_referenced_bank_account_identity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.bank_name <> OLD.bank_name
     OR NEW.account_name <> OLD.account_name
     OR NEW.account_number <> OLD.account_number
     OR NEW.currency <> OLD.currency
     OR NEW.country <> OLD.country
     OR NEW.account_rail <> OLD.account_rail
     OR NEW.routing_number <> OLD.routing_number
     OR NEW.sort_code <> OLD.sort_code THEN
    IF EXISTS (SELECT 1 FROM public.bank_transfer_payments WHERE bank_account_id = OLD.id LIMIT 1)
       OR EXISTS (SELECT 1 FROM public.bank_transaction_allocations WHERE bank_account_id = OLD.id LIMIT 1)
       OR EXISTS (SELECT 1 FROM public.bank_statement_imports WHERE bank_account_id = OLD.id LIMIT 1) THEN
      RAISE EXCEPTION 'Bank account #% identity details cannot be modified while payment, allocation, or statement records reference it. Create a versioned replacement account instead.', OLD.id
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Set confirmed international pricing: USD = $5.00 (500 cents), GBP = £4.00 (400 pence); retain NGN = ₦3,500 (350000 kobo)
INSERT INTO public.settings (key, value) VALUES
  ('digitalEditionPriceKobo', '350000')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.settings (key, value) VALUES
  ('digitalPriceUsdCents', '500'),
  ('digitalPriceGbpPence', '400')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

-- In live production (where bank transfer payments and the verified NGN account are already active),
-- enable the existing verified USD & GBP domiciliary accounts without affecting fresh unconfigured test databases.
UPDATE public.bank_accounts
SET enabled = true,
    updated_at = NOW()
WHERE account_number IN ('2002256283', '2002391667')
  AND account_rail = 'domiciliary'
  AND enabled = false
  AND EXISTS (
    SELECT 1 FROM public.settings
    WHERE key = 'bankTransferEnabled' AND value = 'true'
  )
  AND EXISTS (
    SELECT 1 FROM public.bank_accounts
    WHERE account_number = '1996043204' AND enabled = true
  );
