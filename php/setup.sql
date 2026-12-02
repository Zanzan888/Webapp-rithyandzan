-- ============================================================
-- ZanSoft MySQL Setup
-- Run this in phpMyAdmin → database "webapp" → SQL tab
-- ============================================================

CREATE TABLE IF NOT EXISTS categories (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  slug        VARCHAR(100) NOT NULL UNIQUE,
  name        VARCHAR(255) NOT NULL,
  description TEXT,
  sub         JSON,
  sort        INT DEFAULT 0,
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS applications (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(255) NOT NULL,
  slug             VARCHAR(255) NOT NULL UNIQUE,
  description      TEXT,
  long_description TEXT,
  category         VARCHAR(100) DEFAULT 'utilities',
  ver              VARCHAR(50),
  os               VARCHAR(100) DEFAULT 'Windows 10+',
  publisher        VARCHAR(255),
  publisher_url    VARCHAR(500),
  official_url     VARCHAR(500),
  license          VARCHAR(100) DEFAULT 'Free',
  icon_url         VARCHAR(500),
  size             BIGINT,
  featured         TINYINT(1) DEFAULT 0,
  recommended      TINYINT(1) DEFAULT 0,
  published        TINYINT(1) DEFAULT 0,
  downloads        INT DEFAULT 0,
  requirements     JSON,
  changelog        JSON,
  created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS download_links (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  application_id INT NOT NULL,
  label          VARCHAR(255),
  url            TEXT NOT NULL,
  type           ENUM('external','mega','r2','gdrive','direct') DEFAULT 'external',
  sort           INT DEFAULT 0,
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS download_clicks (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  application_id INT NOT NULL,
  link_id        INT,
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- ── Default categories ───────────────────────────────────────
INSERT IGNORE INTO categories (slug, name, description, sub, sort) VALUES
  ('all-apps',    'All Apps',          'Every application in the ZanSoft library.',   '[]', 0),
  ('windows',     'Windows',           'Desktop software for Windows.',                '["Optimization","Productivity"]', 1),
  ('ai-tools',    'AI Tools',          'AI assistants and generative tools.',          '["LLM Clients","Image Generation"]', 2),
  ('developer',   'Developer',         'IDEs, editors and dev utilities.',             '["IDEs","Database Tools"]', 3),
  ('graphics',    'Graphics & Design', 'Creative and design software.',                '["Image Editing","Illustration"]', 4),
  ('video-audio', 'Video & Audio',     'Media creation and playback.',                 '["Video Editing","Audio"]', 5),
  ('utilities',   'Utilities',         'System utilities and helpers.',                '["Compression","Security"]', 6),
  ('games',       'Games',             'Games and related launchers.',                 '["Launchers","Emulators"]', 7);
