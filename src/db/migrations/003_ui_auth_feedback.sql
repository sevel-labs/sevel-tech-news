-- Interface du bureau accessible par un lien public : comptes, sessions et avis.
-- Les mots de passe sont stockés hachés (scrypt), les jetons de session sous forme de SHA-256.

CREATE TABLE ui_users (
  name TEXT PRIMARY KEY,
  pass_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE ui_sessions (
  token_hash TEXT PRIMARY KEY,
  user_name TEXT NOT NULL REFERENCES ui_users(name) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_ui_sessions_user ON ui_sessions(user_name);

-- Avis du bureau sur une édition (item_position NULL : avis général ou sur l'accroche).
CREATE TABLE edition_feedback (
  id INTEGER PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  item_position INTEGER,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_feedback_edition ON edition_feedback(edition_id);
