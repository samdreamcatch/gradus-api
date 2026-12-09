-- Cover videos are now at most 20 s (checked on the phone, then compressed to 720p),
-- so the plan-media bucket's per-file limit drops from 50 MB to 20 MB. Cover images in
-- the same bucket are shrunk JPEGs, far below this. Files already stored are unaffected.
UPDATE storage.buckets
SET file_size_limit = 20971520
WHERE id = 'plan-media';
