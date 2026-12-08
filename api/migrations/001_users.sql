CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('player', 'admin'))
);

CREATE UNIQUE INDEX users_email_key ON users (lower(email));
