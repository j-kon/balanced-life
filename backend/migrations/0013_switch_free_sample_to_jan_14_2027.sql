-- Switch the exclusive free devotional sample from January 1, 2027 to January 14, 2027.
-- Preserves all devotional content, payment settings, and other devotional rows.

UPDATE devotionals
SET sample = 0,
    updated_at = datetime('now')
WHERE date <> '2027-01-14'
  AND sample = 1;

UPDATE devotionals
SET sample = 1,
    published = 1,
    review_status = 'approved',
    updated_at = datetime('now')
WHERE date = '2027-01-14';
