-- Validation des éditions par le bureau dans l'interface. Une validation porte sur une version précise
-- (empreinte du contenu) : toute modification ultérieure la rend caduque.

CREATE TABLE edition_approvals (
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (edition_id, user_name)
);
