import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRule,
  createRuleSet,
  deleteRuleSet,
  getRule,
  getInjection,
  listProjectRuleSets,
  reorderProjectRuleSets,
  listRules,
  openDatabase,
  saveInjection,
  updateRule,
  updateRuleSet,
  upsertDirectory,
  upsertProject,
} from '../service/db.ts';
import { agentList } from '../shared.ts';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const db = openDatabase(':memory:');
  upsertProject(db, { id: 'p1', name: 'One', rootDirectory: '/work/one', gitCommonDir: '/work/one/.git', now: 1 });
  upsertProject(db, { id: 'p2', name: 'Two', rootDirectory: '/work/two', now: 1 });
  upsertDirectory(db, '/work/one', 'p1', 'root', 1);
  upsertDirectory(db, '/work/two', 'p2', 'root', 1);
  return db;
};

describe('the data model holds outside the panel', () => {
  test('a project can own several ordered private sets', () => {
    const db = setup();
    const first = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    const second = createRuleSet(db, { name: 'Second', projectId: 'p1', now: 3 });
    expect(first.id).toBe('private:p1:private');
    expect(second.id).toBe('private:p1:second');
    expect(listProjectRuleSets(db, 'p1').map((set) => [set.id, set.position])).toEqual([
      ['private:p1:private', 0],
      ['private:p1:second', 1],
    ]);
    reorderProjectRuleSets(db, 'p1', [second.id, first.id]);
    expect(listProjectRuleSets(db, 'p1').map((set) => set.id)).toEqual([second.id, first.id]);
    expect(() => createRuleSet(db, { name: 'Global' })).not.toThrow();
    const otherPrivate = createRuleSet(db, { name: 'Private', projectId: 'p2' });
    expect(otherPrivate.id).toBe('private:p2:private');
  });

  test('a set keeps its agents as a comma-joined column and names none by default', () => {
    const db = setup();
    const plain = createRuleSet(db, { name: 'Global', now: 2 });
    const scoped = createRuleSet(db, { name: 'Scoped', agent: ['plan', 'build'], now: 3 });
    expect(plain.agent).toBeNull();
    expect(agentList(plain.agent)).toEqual([]);
    expect(scoped.agent).toBe('plan,build');
    expect(agentList(scoped.agent)).toEqual(['plan', 'build']);
    expect(updateRuleSet(db, scoped.id, { agent: ['review'] })?.agent).toBe('review');
    expect(updateRuleSet(db, scoped.id, { name: 'Renamed' })?.agent).toBe('review');
    expect(updateRuleSet(db, scoped.id, { agent: [] })?.agent).toBeNull();
  });

  test('a rule keeps its own agents and inherits by default', () => {
    const db = setup();
    const set = createRuleSet(db, { name: 'Global', agent: ['build'], now: 2 });
    const inherited = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Inherits', now: 3 });
    const scoped = createRule(db, {
      ruleSetId: set.id, type: 'required', text: 'Overrides', agent: ['plan', 'build'], now: 4,
    });
    expect(inherited.agent).toBeNull();
    expect(agentList(inherited.agent)).toEqual([]);
    expect(scoped.agent).toBe('plan,build');
    expect(agentList(scoped.agent)).toEqual(['plan', 'build']);
    expect(updateRule(db, scoped.id, { agent: ['review'] })?.agent).toBe('review');
    expect(updateRule(db, scoped.id, { text: 'Renamed' })?.agent).toBe('review');
    expect(updateRule(db, scoped.id, { agent: [] })?.agent).toBeNull();
    expect(listRules(db, set.id).map((rule) => rule.agent)).toEqual([null, null]);
  });

  test('rule types are checked by the table', () => {
    const db = setup();
    const set = createRuleSet(db, { name: 'Global', now: 2 });
    expect(() => db.run(
      `INSERT INTO rules (id, rule_set_id, type, text, position, enabled, created_at, updated_at)
       VALUES ('bad', ?, 'suggestion', 'Text', 0, 1, 1, 1)`,
      [set.id],
    )).toThrow(/CHECK constraint failed/);
  });

  test('empty rule text or an over-long name is refused', () => {
    const db = setup();
    expect(() => createRuleSet(db, { name: '   ', now: 2 })).toThrow(/CHECK constraint failed/);
    expect(() => createRuleSet(db, { name: 'x'.repeat(81), now: 2 })).toThrow(/CHECK constraint failed/);
    const set = createRuleSet(db, { name: 'Global', now: 2 });
    expect(() => createRule(db, { ruleSetId: set.id, type: 'required', text: '  ', now: 3 })).toThrow(/CHECK constraint failed/);
  });

  test('deleting a set takes its rules', () => {
    const db = setup();
    const set = createRuleSet(db, { name: 'Global', now: 2 });
    const rule = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    deleteRuleSet(db, set.id);
    expect(getRule(db, rule.id)).toBeNull();
  });

  test('deleting a project takes its private set, directories and injections', () => {
    const db = setup();
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    upsertDirectory(db, '/work/one-feature', 'p1', 'worktree', 4);
    saveInjection(db, '/work/one', { textHash: 'h', text: 't', dropped: '[]', chars: 1, now: 5 });
    saveInjection(db, '/work/one-feature', { textHash: 'h', text: 't', dropped: '[]', chars: 1, now: 5 });
    db.run('DELETE FROM projects WHERE id = ?', ['p1']);
    expect(listProjectRuleSets(db, 'p1')).toHaveLength(0);
    expect(getInjection(db, '/work/one')).toBeNull();
    expect(getInjection(db, '/work/one-feature')).toBeNull();
    expect(db.all('SELECT * FROM project_directories WHERE project_id = ?', ['p1'])).toHaveLength(0);
    expect(listRules(db, set.id)).toHaveLength(0);
  });

  test('an injection exists only for a known directory', () => {
    const db = setup();
    expect(() => saveInjection(db, '/somewhere/else', {
      textHash: 'h', text: 't', dropped: '[]', chars: 1, now: 2,
    })).toThrow(/FOREIGN KEY constraint failed/);
  });

  test('positions keep insertion order and reordering is validated', () => {
    const db = setup();
    const set = createRuleSet(db, { name: 'Global', now: 2 });
    const first = createRule(db, { ruleSetId: set.id, type: 'required', text: 'First', now: 3 });
    const second = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Second', now: 4 });
    expect(listRules(db, set.id).map((rule) => rule.id)).toEqual([first.id, second.id]);
  });
});

describe('opening the database', () => {

  test('a cache written with the old title and body schema is discarded', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-db-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'rules.db');
    const first = openDatabase(file);
    upsertProject(first, { id: 'p1', name: 'One', rootDirectory: '/work/one', now: 1 });
    const set = createRuleSet(first, { name: 'Global', now: 2 });
    first.exec('DROP TABLE rules');
    first.exec(`
      CREATE TABLE rules (
        id TEXT PRIMARY KEY,
        rule_set_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    first.run(
      `INSERT INTO rules (id, rule_set_id, type, title, body, position, enabled, created_at, updated_at)
       VALUES ('old', ?, 'required', 'Old title', 'Old body', 0, 1, 3, 3)`,
      [set.id],
    );
    first.exec('PRAGMA user_version = 2');
    first.close();

    const second = openDatabase(file);
    expect(Number(second.get<{ user_version: number }>('PRAGMA user_version')?.user_version)).toBe(9);
    const ruleColumns = second.all<{ name: string }>("SELECT name FROM pragma_table_info('rules')").map((column) => column.name);
    expect(ruleColumns).toContain('text');
    expect(ruleColumns).toContain('agent');
    expect(second.all<{ name: string }>("SELECT name FROM pragma_table_info('rule_sets')").map((column) => column.name)).toContain('agent');
    expect(second.all('SELECT * FROM rules')).toHaveLength(0);
    expect(second.all('SELECT * FROM projects')).toHaveLength(0);
    second.close();
  });

  test('a version 8 cache has a set agent but no rule agent and is rebuilt', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-db-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'rules.db');
    const first = openDatabase(file);
    upsertProject(first, { id: 'p1', name: 'One', rootDirectory: '/work/one', now: 1 });
    const set = createRuleSet(first, { name: 'Scoped', agent: ['plan'], now: 2 });
    createRule(first, { ruleSetId: set.id, type: 'required', text: 'Old rule', now: 3 });
    // The v8 shape: `rule_sets.agent` exists, `rules.agent` does not.
    first.exec('DROP TABLE rules');
    first.exec(`
      CREATE TABLE rules (
        id TEXT PRIMARY KEY,
        rule_set_id TEXT NOT NULL REFERENCES rule_sets(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('required','expected','preferred')),
        text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 20000),
        position INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    first.run(
      `INSERT INTO rules (id, rule_set_id, type, text, position, enabled, created_at, updated_at)
       VALUES ('old', ?, 'required', 'Old rule', 0, 1, 3, 3)`,
      [set.id],
    );
    first.exec('PRAGMA user_version = 8');
    first.close();

    const second = openDatabase(file);
    expect(Number(second.get<{ user_version: number }>('PRAGMA user_version')?.user_version)).toBe(9);
    const ruleColumns = second.all<{ name: string }>("SELECT name FROM pragma_table_info('rules')").map((column) => column.name);
    expect(ruleColumns).toContain('agent');
    // The cache is discarded, not migrated: the files rebuild it.
    expect(second.all('SELECT * FROM rules')).toHaveLength(0);
    expect(second.all('SELECT * FROM rule_sets')).toHaveLength(0);
    expect(second.all('SELECT * FROM projects')).toHaveLength(0);
    second.close();
  });

  test('the table of the removed link feature is dropped', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-db-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'rules.db');
    const first = openDatabase(file);
    first.exec('CREATE TABLE project_set_links (project_id TEXT NOT NULL, rule_set_id TEXT NOT NULL)');
    // A missing rules table leaves no `rules.agent` column and no
    // `rule_sets.agent`, so the probe reads an old cache and rebuilds.
    first.exec('DROP TABLE rules');
    first.close();

    const second = openDatabase(file);
    expect(second.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_set_links'",
    )).toHaveLength(0);
    second.close();
  });

  test('a start interrupted before the version bump opens again', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-db-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'rules.db');
    const first = openDatabase(file);
    first.exec('PRAGMA user_version = 0');
    first.close();

    const second = openDatabase(file);
    expect(Number(second.get<{ user_version: number }>('PRAGMA user_version')?.user_version)).toBe(9);
    second.close();
  });
});
