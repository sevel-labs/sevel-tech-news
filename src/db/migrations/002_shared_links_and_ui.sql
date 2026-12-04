-- Liens partagés à la main dans le groupe Tech News (par n'importe quel membre, ou importés d'un export
-- de la discussion). Le bot ne republie jamais une URL de cette table.
-- Vie privée : on ne garde que le lien, sa date et le titre public de la page, jamais l'auteur ni le texte du message.
CREATE TABLE group_links (
  url_norm TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  first_shared_at TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('whatsapp', 'import', 'bot')),
  page_title TEXT
);
CREATE INDEX idx_group_links_shared ON group_links(first_shared_at);

-- Informations du brouillon affichées au bureau (DM et interface web).
ALTER TABLE editions ADD COLUMN skipped TEXT;   -- JSON [{section, reason}]
ALTER TABLE editions ADD COLUMN warnings TEXT;  -- JSON [string]
