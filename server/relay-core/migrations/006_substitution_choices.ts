/**
 * Migration 006 — household substitution choices become a synchronized
 * store (ADR-0108).
 *
 * Up: create `store_substitution_choices` in the shared per-store shape,
 * using the vocabulary-derived table name so its CHECK and metadata
 * columns cannot drift from the other store tables. Down: drop exactly
 * what up created — the map has no external references to fold anywhere.
 */

import { storeTableName } from '../stores'
import type { MigrationStep } from '../migrations'

const TABLE = storeTableName('substitutionChoices')

export const MIGRATION_006: MigrationStep = {
  version: 6,
  name: 'substitution choices become a synchronized store (ADR-0108)',
  expects: [TABLE],
  up: [
    `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  code TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  ],
  down: [`DROP TABLE IF EXISTS ${TABLE}`],
}
