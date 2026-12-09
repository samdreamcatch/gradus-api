-- Images inside a plan's description and notes (the app's formatting editor writes
-- Markdown `![](url)`): a PUBLIC bucket, because the text is read for months by anyone the
-- plan reaches (athletes, parents, the public /p/<token> page, the marketplace), so the
-- link must never expire. Only images; 5 MB each (the app sends a shrunk JPEG).
--
-- A signed-in user writes only under their own folder, `<auth.uid()>/<file>`; anyone may
-- read (public bucket: `/storage/v1/object/public/plan-text-images/...`). Covers stay in
-- the private plan-media bucket.
-- Additive. Safe to apply before or after the app that uses it.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'plan-text-images',
  'plan-text-images',
  true,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic']
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Plan text images: upload to own folder" ON storage.objects;
CREATE POLICY "Plan text images: upload to own folder"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'plan-text-images'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

-- Storage needs a read rule of its own (public URLs aside) to change or delete a file.
DROP POLICY IF EXISTS "Plan text images: read own" ON storage.objects;
CREATE POLICY "Plan text images: read own"
ON storage.objects FOR SELECT
TO authenticated
USING (bucket_id = 'plan-text-images' AND (storage.foldername(name))[1] = auth.uid()::text);

DROP POLICY IF EXISTS "Plan text images: change own" ON storage.objects;
CREATE POLICY "Plan text images: change own"
ON storage.objects FOR UPDATE
TO authenticated
USING (bucket_id = 'plan-text-images' AND (storage.foldername(name))[1] = auth.uid()::text)
WITH CHECK (bucket_id = 'plan-text-images' AND (storage.foldername(name))[1] = auth.uid()::text);

DROP POLICY IF EXISTS "Plan text images: delete own" ON storage.objects;
CREATE POLICY "Plan text images: delete own"
ON storage.objects FOR DELETE
TO authenticated
USING (bucket_id = 'plan-text-images' AND (storage.foldername(name))[1] = auth.uid()::text);
