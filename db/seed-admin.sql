INSERT OR IGNORE INTO users (
  id,
  email,
  phone,
  password_hash,
  full_name,
  country,
  role,
  status,
  verification_status
) VALUES (
  'admin-seed-001',
  'admin@velox.test',
  '+1 305 555 0100',
  '5e265d8ecfa83bfd92fa77c480f8d3e9e96f292a669b47a369af234ea9427c75',
  'Velox Platform Admin',
  'US',
  'admin',
  'active',
  'verified'
);
