-- Long-lived, self-renewing sign-ins (30 days, refreshed while in use) need a way
-- to end every session for an account — e.g. after a password change or reset.
-- Tokens carry the account's token_version; bumping it invalidates older tokens.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;
