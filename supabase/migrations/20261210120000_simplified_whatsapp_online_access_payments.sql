-- Balanced Life: Simplified Online Access Payment System (WhatsApp-Assisted Bank Transfer)
-- Non-destructive migration preserving all existing users, entitlements, bank accounts, payments, and audit trails.

-- 1. Extend bank_accounts with country & international transfer routing fields (US routing number, UK sort code, optional SWIFT/IBAN/account type)
ALTER TABLE public.bank_accounts
  ADD COLUMN IF NOT EXISTS country text NOT NULL DEFAULT 'NG'
    CHECK (country IN ('NG', 'US', 'GB')),
  ADD COLUMN IF NOT EXISTS routing_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS iban text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS swift_bic text NOT NULL DEFAULT '';

-- Align country column with currency for existing rows without altering enabled state or account identity
UPDATE public.bank_accounts
SET country = CASE
  WHEN currency = 'USD' THEN 'US'
  WHEN currency = 'GBP' THEN 'GB'
  ELSE 'NG'
END
WHERE (currency = 'USD' AND country <> 'US')
   OR (currency = 'GBP' AND country <> 'GB')
   OR (currency = 'NGN' AND country <> 'NG');

CREATE INDEX IF NOT EXISTS idx_bank_accounts_country_enabled
  ON public.bank_accounts (country, enabled, is_default DESC, id ASC);

-- Update immutability trigger on referenced bank accounts to also protect country, routing_number, and sort_code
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

-- 2. Extend bank_transfer_payments and digital_purchases with payment_country & channel for multi-country filtering
ALTER TABLE public.bank_transfer_payments
  ADD COLUMN IF NOT EXISTS payment_country text NOT NULL DEFAULT 'NG'
    CHECK (payment_country IN ('NG', 'US', 'GB')),
  ADD COLUMN IF NOT EXISTS payment_channel text NOT NULL DEFAULT 'checkout'
    CHECK (payment_channel IN ('checkout', 'whatsapp_manual'));

UPDATE public.bank_transfer_payments
SET payment_country = CASE
  WHEN currency = 'USD' THEN 'US'
  WHEN currency = 'GBP' THEN 'GB'
  ELSE 'NG'
END
WHERE (currency = 'USD' AND payment_country <> 'US')
   OR (currency = 'GBP' AND payment_country <> 'GB')
   OR (currency = 'NGN' AND payment_country <> 'NG');

CREATE INDEX IF NOT EXISTS idx_btp_currency_country_created
  ON public.bank_transfer_payments (currency, payment_country, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_btp_customer_email_lower
  ON public.bank_transfer_payments (lower(customer_email))
  WHERE customer_email <> '';

ALTER TABLE public.digital_purchases
  ADD COLUMN IF NOT EXISTS payment_country text NOT NULL DEFAULT 'NG'
    CHECK (payment_country IN ('NG', 'US', 'GB'));

UPDATE public.digital_purchases
SET payment_country = CASE
  WHEN currency = 'USD' THEN 'US'
  WHEN currency = 'GBP' THEN 'GB'
  ELSE 'NG'
END
WHERE (currency = 'USD' AND payment_country <> 'US')
   OR (currency = 'GBP' AND payment_country <> 'GB')
   OR (currency = 'NGN' AND payment_country <> 'NG');

CREATE INDEX IF NOT EXISTS idx_dp_currency_country_created
  ON public.digital_purchases (currency, payment_country, created_at DESC);

-- 3. Initialize configurable multi-currency pricing & official WhatsApp settings without overwriting existing values
INSERT INTO public.settings (key, value) VALUES
  ('whatsappSupportNumber', '+2349055002143'),
  ('whatsappSupportDisplay', '0905 500 2143'),
  ('digitalPriceUsdCents', '300'),
  ('digitalPriceGbpPence', '')
ON CONFLICT (key) DO NOTHING;
