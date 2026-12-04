-- Schéma initial (section 6 de la spec).
-- Écarts assumés par rapport à la spec :
--   articles.hn_comments : nécessaire pour la règle "Discussion HN si plus de 50 commentaires".
--   articles.meta : JSON libre (repo GitHub associé à un papier HF, langage d'un repo, etc.).
-- Les dates sont stockées en ISO 8601 UTC.

CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE articles (
  id INTEGER PRIMARY KEY,
  url_norm TEXT UNIQUE NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  source_id TEXT NOT NULL,
  feed TEXT NOT NULL CHECK (feed IN ('news', 'paper', 'repo')),
  snippet TEXT,
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  hn_points INTEGER,
  hn_comments INTEGER,
  hn_url TEXT,
  upvotes INTEGER,
  stars INTEGER,
  meta TEXT
);
CREATE INDEX idx_articles_published ON articles(published_at);
CREATE INDEX idx_articles_feed_published ON articles(feed, published_at);

CREATE TABLE editions (
  id INTEGER PRIMARY KEY,
  iso_week TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('awaiting_validation', 'published', 'cancelled', 'expired')),
  hook TEXT,
  created_at TEXT NOT NULL,
  reminded_at TEXT,
  validated_by TEXT,
  published_at TEXT,
  header_msg_id TEXT
);

CREATE TABLE edition_items (
  id INTEGER PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES editions(id),
  position INTEGER NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('news', 'repo', 'paper')),
  slot TEXT NOT NULL CHECK (slot IN ('exploit', 'explore')),
  angle TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  links TEXT NOT NULL,
  theme TEXT NOT NULL,
  kind TEXT NOT NULL,
  article_ids TEXT NOT NULL,
  wa_msg_id TEXT,
  published_at TEXT,
  score_final REAL
);
CREATE INDEX idx_items_edition ON edition_items(edition_id);
CREATE UNIQUE INDEX idx_items_wa_msg ON edition_items(wa_msg_id) WHERE wa_msg_id IS NOT NULL;

CREATE TABLE reactions (
  wa_msg_id TEXT NOT NULL,
  reactor_jid TEXT NOT NULL,
  emoji TEXT NOT NULL,
  reacted_at TEXT NOT NULL,
  PRIMARY KEY (wa_msg_id, reactor_jid)
);

CREATE TABLE swap_pool (
  edition_id INTEGER NOT NULL,
  section TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_swap_pool_edition ON swap_pool(edition_id, section, rank);

CREATE TABLE style_examples (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES edition_items(id),
  before_title TEXT NOT NULL,
  before_body TEXT NOT NULL,
  after_title TEXT NOT NULL,
  after_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
