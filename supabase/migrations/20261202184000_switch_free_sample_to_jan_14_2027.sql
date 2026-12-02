-- Switch the exclusive free devotional sample from January 1, 2027 to January 14, 2027.
-- Preserves all devotional content, payment settings, and other devotional rows.

UPDATE public.devotionals
SET sample = false,
    updated_at = NOW()::text
WHERE date <> '2027-01-14'
  AND sample = true;

UPDATE public.devotionals
SET sample = true,
    published = true,
    review_status = 'approved',
    updated_at = NOW()::text
WHERE date = '2027-01-14';
