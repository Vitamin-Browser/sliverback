import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuleScopes, reviewTarget } from '../src/rule_store.mjs';
import { captureSiteSnapshot } from '../src/sliverback_store.mjs';

test('rule_store supports in-memory session scope and pauseRules/resumeRules while preserving disk rules', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-rule-store-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const url = 'https://ledger.example/inbox';
  const snap = await captureSiteSnapshot(url, {
    storeDir: tmpDir,
    useChrome: false,
    privilegedSnapshot: { html: '<main><h1>Inbox</h1></main>' },
  });
  const siteKey = snap.siteKey;

  // reviewTarget accepts 'session' scope
  const sessTarget = reviewTarget(siteKey, url, 'session', 'readonly', tmpDir);
  assert.equal(sessTarget.scope, 'session');

  const store = createRuleScopes();

  // Persist a page rule to disk
  store.applyPlanMutationsToScope(
    { scope: 'page', siteKey, url, ownerStoreDir: tmpDir },
    { id: 'page_rule_1', action: 'apply_plan', dom_css_rules: [{ id: 'sub_1', css: '.ad { display: none; }' }] },
  );

  // Add an ephemeral in-memory session rule
  const sessSaved = store.applyPlanMutationsToScope(
    { scope: 'session', siteKey, url, ownerStoreDir: tmpDir },
    { id: 'session_rule_1', action: 'apply_plan', dom_css_rules: [{ css: '.banner { opacity: 0.2; }' }] },
  );
  assert.equal(sessSaved.changed, true);

  // Session rule must NOT be written to disk
  const uxRulesFile = path.join(tmpDir, 'sites', siteKey, 'ux_rules.json');
  const onDisk = JSON.parse(fs.readFileSync(uxRulesFile, 'utf8'));
  assert.deepEqual(onDisk.rules.map((r) => r.id), ['page_rule_1']);

  // resolveRulesForTarget includes both page and session rules in merged
  const r1 = store.resolveRulesForTarget({ url, siteKey, ownerStoreDir: tmpDir });
  assert.deepEqual(r1.page.map((r) => r.id), ['page_rule_1']);
  assert.deepEqual(r1.session.map((r) => r.id), ['session_rule_1']);
  assert.deepEqual(r1.merged.map((r) => r.id), ['page_rule_1', 'session_rule_1']);
  assert.deepEqual(r1.paused, []);

  // Pause page_rule_1 -> marked in paused, excluded from merged and documentRules, preserved on disk!
  const pauseRes = store.applyPlanMutationsToScope(
    { scope: 'page', siteKey, url, ownerStoreDir: tmpDir },
    { action: 'pause_rules', pause_rules: ['page_rule_1'] },
  );
  assert.equal(pauseRes.changed, true);

  const r2 = store.resolveRulesForTarget({ url, siteKey, ownerStoreDir: tmpDir });
  assert.deepEqual(r2.paused, ['page_rule_1']);
  assert.deepEqual(r2.page.map((r) => r.id), ['page_rule_1'], 'paused rule stays in page scope on disk');
  assert.deepEqual(r2.merged.map((r) => r.id), ['session_rule_1'], 'paused rule excluded from active merged');

  const doc2 = store.documentRules(siteKey, tmpDir);
  assert.deepEqual(doc2.documentRules.all.map((r) => r.id), ['session_rule_1']);

  // Resume page_rule_1 -> returns to merged
  const resumeRes = store.applyPlanMutationsToScope(
    { scope: 'page', siteKey, url, ownerStoreDir: tmpDir },
    { action: 'resume_rules', resume_rules: ['page_rule_1'] },
  );
  assert.equal(resumeRes.changed, true);
  const r3 = store.resolveRulesForTarget({ url, siteKey, ownerStoreDir: tmpDir });
  assert.deepEqual(r3.paused, []);
  assert.deepEqual(r3.merged.map((r) => r.id), ['page_rule_1', 'session_rule_1']);

  // clearSessionState() clears in-memory session rules cleanly while preserving persisted disk rules
  store.clearSessionState({ ownerStoreDir: tmpDir });
  const r4 = store.resolveRulesForTarget({ url, siteKey, ownerStoreDir: tmpDir });
  assert.deepEqual(r4.session, []);
  assert.deepEqual(r4.merged.map((r) => r.id), ['page_rule_1']);

  // Fresh store instance (simulating daemon restart) has zero session rules and retains disk page rule
  const restarted = createRuleScopes();
  const r5 = restarted.resolveRulesForTarget({ url, siteKey, ownerStoreDir: tmpDir });
  assert.deepEqual(r5.session, []);
  assert.deepEqual(r5.merged.map((r) => r.id), ['page_rule_1']);
});

test('non-mutative plans can remove rules but never install content via replace_rules', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-rules-noop-'));
  try {
    const store = createRuleScopes();
    const target = { scope: 'session', siteKey: 'shop', host: 'shop.example.com', ownerStoreDir: tmpDir };
    store.applyPlanMutationsToScope(target, { id: 'keep', action: 'apply_plan', dom_css_rules: [{ id: 'k', css: '.a{color:red}' }] });
    const res = store.applyPlanMutationsToScope(target, {
      action: 'noop',
      summary: 'ok',
      replace_rules: true,
      dom_css_rules: [{ id: 'c', css: 'a{}', dom_code: 'document.title = "x";' }],
    });
    assert.equal(res.changed, false);
    assert.deepEqual(store.readScopeRules(target).all.map((r) => r.id), ['keep']);
    const removed = store.applyPlanMutationsToScope(target, { action: 'keep_existing', summary: 'drop it', remove_rules: ['keep'] });
    assert.equal(removed.changed, true);
    assert.deepEqual(store.readScopeRules(target).all, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
