import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_AUTONOMOUS_ACTION_TYPES,
  CANONICAL_PLAN_ACTIONS,
  SMEAGOL_RULE_FIELDS,
  VALID_RULE_SCOPES,
  normalizePauseResumeRules,
  normalizeRuleScope,
  resolvePlanRuleScope,
  validateSafeSmeagolPlan,
} from '../src/plan_contract.mjs';

const PAGE = 'https://app.example.com/dashboard';

test('canonical actions, rule fields, scopes, and autonomous page actions are complete', () => {
  for (const act of [
    'apply_plan', 'noop', 'keep_existing', 'pause_rules', 'resume_rules',
    'clarify', 'window_command', 'window_reply', 'refuse_mutative', 'escalate_external_agent',
  ]) {
    assert.ok(CANONICAL_PLAN_ACTIONS.includes(act), `missing action ${act}`);
  }
  assert.ok(SMEAGOL_RULE_FIELDS.includes('source_hooks'), 'source_hooks must be in SMEAGOL_RULE_FIELDS');
  assert.deepEqual([...VALID_RULE_SCOPES], ['global', 'domain', 'page', 'session']);
  for (const pa of [
    'click', 'fill', 'type', 'select', 'check', 'uncheck', 'hover', 'press',
    'submit', 'navigate', 'wait_for', 'back', 'forward', 'hide', 'scroll', 'answer', 'done',
  ]) {
    assert.ok(ALLOWED_AUTONOMOUS_ACTION_TYPES.has(pa), `missing page_action type ${pa}`);
  }
});

test('normalizeRuleScope handles global/domain/page/session and flags conflicting scope vs rule_scope', () => {
  assert.deepEqual(normalizeRuleScope({ scope: 'session' }), { ok: true, conflict: false, scope: 'session', explicit: true });
  assert.deepEqual(normalizeRuleScope({ rule_scope: 'domain', scope: 'DOMAIN' }), { ok: true, conflict: false, scope: 'domain', explicit: true });

  const conflict = normalizeRuleScope({ scope: 'page', rule_scope: 'global' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.error, 'conflicting_rule_scope');

  assert.equal(validateSafeSmeagolPlan({
    action: 'apply_plan',
    scope: 'page',
    rule_scope: 'global',
    dom_css_rules: [{ css: 'body { color: blue; }' }],
  }, PAGE), null);
});

test('normalizePauseResumeRules accepts both pause_rules and legacy rule_ids alias', () => {
  const fromLegacy = normalizePauseResumeRules({ action: 'pause_rules', rule_ids: ['r1', 'r2', 'r1'] });
  assert.equal(fromLegacy.ok, true);
  assert.deepEqual(fromLegacy.pause_rules, ['r1', 'r2']);

  const validatedPause = validateSafeSmeagolPlan({ action: 'pause_rules', rule_ids: ['r1', 'r2'], scope: 'session' }, PAGE);
  assert.ok(validatedPause);
  assert.equal(validatedPause.action, 'pause_rules');
  assert.deepEqual(validatedPause.pause_rules, ['r1', 'r2']);
  assert.equal('rule_ids' in validatedPause, false);
  assert.equal(validatedPause.rule_scope, 'session');

  const validatedResume = validateSafeSmeagolPlan({ action: 'resume_rules', resume_rules: ['r1'] }, PAGE);
  assert.ok(validatedResume);
  assert.deepEqual(validatedResume.resume_rules, ['r1']);
});

test('validateSafeSmeagolPlan supports all canonical actions, source_hooks, autonomous actions, and AST security checks', () => {
  assert.equal(validateSafeSmeagolPlan({ action: 'noop', summary: 'Already clean' }, PAGE)?.action, 'noop');
  assert.equal(validateSafeSmeagolPlan({ action: 'keep_existing', summary: 'Existing rules still fit' }, PAGE)?.action, 'keep_existing');
  const clarify = validateSafeSmeagolPlan({ action: 'clarify', question: 'Hide sidebar or header?' }, PAGE);
  assert.equal(clarify?.action, 'clarify');
  assert.equal(clarify?.question, 'Hide sidebar or header?');
  assert.equal(validateSafeSmeagolPlan({ action: 'window_command', command: '/pin 12 15' }, PAGE)?.command, '/pin 12 15');
  assert.equal(validateSafeSmeagolPlan({ action: 'window_reply', summary: 'Tabs 12 and 15 are open.' }, PAGE)?.action, 'window_reply');

  // source_hooks accepted in apply_plan
  const hookPlan = validateSafeSmeagolPlan({
    action: 'apply_plan',
    source_hooks: [{ virtual_path: 'src/app.js', find: 'const n = 1;', replace: 'const n = 2;' }],
  }, PAGE);
  assert.ok(hookPlan);
  assert.equal(hookPlan.source_hooks.length, 1);

  // Autonomous page_actions (wait_for, back, forward, done) accepted in autonomous mode, rejected in readonly
  const autoPlan = {
    action: 'apply_plan',
    page_actions: [
      { type: 'wait_for', selector: '#ready' },
      { type: 'click', selector: '#next' },
      { type: 'back' },
      { type: 'forward' },
      { type: 'done', answer: 'Finished' },
    ],
  };
  assert.equal(validateSafeSmeagolPlan(autoPlan, PAGE, 'readonly'), null);
  assert.ok(validateSafeSmeagolPlan(autoPlan, PAGE, 'autonomous'));

  // AST-obfuscated JS rejected by validateSafeSmeagolPlan
  assert.equal(validateSafeSmeagolPlan({
    action: 'apply_plan',
    dom_css_rules: [{ id: 'bad', dom_code: 'const x = Reflect.get(document, "coo" + "kie");' }],
  }, PAGE), null);
});

test('a plan may narrow the requested rule scope, but widening it needs the user', () => {
  assert.deepEqual(resolvePlanRuleScope({ rule_scope: 'session' }, 'page'), { scope: 'session', requested: 'page', widened: false, invalid: false });
  assert.deepEqual(resolvePlanRuleScope({ scope: 'page' }, 'domain'), { scope: 'page', requested: 'domain', widened: false, invalid: false });
  assert.equal(resolvePlanRuleScope({}, 'domain').scope, 'domain', 'no plan scope keeps the request');
  for (const wide of ['domain', 'global']) {
    const r = resolvePlanRuleScope({ rule_scope: wide }, 'page');
    assert.equal(r.scope, wide);
    assert.equal(r.widened, true, wide + ' from a page request is a widening');
  }
  assert.equal(resolvePlanRuleScope({ scope: 'global' }, 'global').widened, false);
  const conflict = resolvePlanRuleScope({ scope: 'global', rule_scope: 'page' }, 'page');
  assert.deepEqual([conflict.scope, conflict.widened, conflict.invalid], ['page', false, true]);
  assert.deepEqual([resolvePlanRuleScope({ rule_scope: 'everywhere' }, 'nonsense').scope, resolvePlanRuleScope(null).scope], ['page', 'page']);
});
