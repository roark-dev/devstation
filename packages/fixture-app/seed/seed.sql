INSERT INTO items (name, note) VALUES
  ('alpha', 'seeded'),
  ('beta', 'seeded'),
  ('gamma', 'seeded')
ON CONFLICT (name) DO NOTHING;
