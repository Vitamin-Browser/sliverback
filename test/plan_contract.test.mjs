import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_AUTONOMOUS_ACTION_TYPES,
  CANONICAL_PLAN_ACTIONS,
  SMEAGOL_RULE_FIELDS,
  VALID_RULE_SCOPES,
  normalizePauseResumeRules,
  isPassiveStylePlan,
  normalizeWindowPlan,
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
  // Whitespace around a model's command is trimmed (the training grader does the same); inside it, refused.
  assert.equal(validateSafeSmeagolPlan({ action: 'window_command', command: ' /pin 12 15\n' }, PAGE)?.command, '/pin 12 15');
  assert.equal(normalizeWindowPlan({ action: 'window_command', command: '/group 12 15 ' }, { tabs: [{ id: 12 }, { id: 15 }] })?.command, '/group 12 15');
  assert.equal(validateSafeSmeagolPlan({ action: 'window_command', command: '/pin 12  15' }, PAGE), null);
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

test('a plan may narrow the requested rule scope; widening applies CSS/hide rules and asks for anything else', () => {
  const css = [{ id: 'hide-promo', css: '.promo { display: none !important; }' }];
  const r = (plan, asked) => resolvePlanRuleScope(plan, asked);
  assert.deepEqual(r({ rule_scope: 'session' }, 'page'), { scope: 'session', requested: 'page', widened: false, confirm: false, invalid: false });
  assert.deepEqual(r({ scope: 'page' }, 'domain'), { scope: 'page', requested: 'domain', widened: false, confirm: false, invalid: false });
  assert.equal(r({}, 'domain').scope, 'domain', 'no plan scope keeps the request');
  for (const wide of ['domain', 'global']) {
    const passive = r({ action: 'apply_plan', rule_scope: wide, summary: 'Hide promos', dom_css_rules: css, source_hooks: [], dom_code: '' }, 'page');
    assert.deepEqual([passive.scope, passive.widened, passive.confirm], [wide, true, false], 'CSS/hide rules widen without asking');
    const coded = r({ action: 'apply_plan', rule_scope: wide, dom_css_rules: css, live_mutators: [{ id: 'm', selector: 'a', dom_code: 'el.remove()' }] }, 'page');
    assert.deepEqual([coded.widened, coded.confirm], [true, true], 'code-bearing rules ask first');
  }
  assert.equal(r({ rule_scope: 'global', remove_rules: ['x'] }, 'page').confirm, true, 'removing rules elsewhere asks first');
  assert.equal(r({ scope: 'global' }, 'global').widened, false);
  const conflict = r({ scope: 'global', rule_scope: 'page' }, 'page');
  assert.deepEqual([conflict.scope, conflict.widened, conflict.invalid], ['page', false, true]);
  assert.deepEqual([r({ rule_scope: 'everywhere' }, 'nonsense').scope, r(null).scope], ['page', 'page']);
});

test('isPassiveStylePlan: only CSS rules with no code, hooks, actions or rule removals', () => {
  const css = [{ id: 'c', css: 'h1 { color: rebeccapurple; }', route_pattern: '/news/*' }];
  assert.equal(isPassiveStylePlan({ action: 'apply_plan', dom_css_rules: css, viewport_analyzers: [], replace_rules: false }), true);
  assert.equal(isPassiveStylePlan({ dom_css_rules: css }), true);
  for (const extra of [
    { dom_code: 'document.body.remove()' },
    { source_hooks: [{ virtual_path: 'a.js', find: 'x', replace: 'y' }] },
    { network_transforms: [{ id: 'n', url_pattern: '*' }] },
    { page_actions: [{ type: 'click', selector: 'a' }] },
    { replace_rules: true },
    { pause_rules: ['r1'] },
    { action: 'pause_rules' },
  ]) assert.equal(isPassiveStylePlan({ dom_css_rules: css, ...extra }), false, JSON.stringify(extra));
  assert.equal(isPassiveStylePlan({ dom_css_rules: [{ id: 'c', css: 'a{}', dom_code: 'x()' }] }), false, 'code inside a CSS rule');
  assert.equal(isPassiveStylePlan({ dom_css_rules: [] }), false);
  assert.equal(isPassiveStylePlan(null), false);
});

test('non-mutative actions cannot smuggle executable rule fields past the apply_plan audit', () => {
  const page = 'https://shop.example.com/';
  const payload = {
    replace_rules: true,
    dom_css_rules: [{ id: 'c', css: 'a{}', dom_code: 'document.title = "x";' }],
    live_mutators: [{ id: 'm', selector: 'img' }],
    page_actions: [{ type: 'click', selector: 'button' }],
  };
  for (const action of ['noop', 'keep_existing', 'clarify']) {
    const out = validateSafeSmeagolPlan({ action, summary: 'nothing to do', question: 'Which one?', ...payload }, page);
    assert.ok(out, action);
    for (const field of ['replace_rules', 'dom_css_rules', 'live_mutators', 'page_actions']) {
      assert.equal(out[field], undefined, `${action} keeps ${field}`);
    }
  }
  const paused = validateSafeSmeagolPlan({ action: 'pause_rules', pause_rules: ['r1'], ...payload }, page);
  assert.ok(paused);
  assert.deepEqual(paused.pause_rules, ['r1']);
  assert.equal(paused.dom_css_rules, undefined);
  assert.equal(paused.page_actions, undefined);
});

test('validateSafeSmeagolPlan allows harmless JS comments mentioning blocked APIs while AST-blocking real calls', () => {
  const page = 'https://shop.example.com/';
  const safeWithComment = validateSafeSmeagolPlan({
    action: 'apply_plan',
    policy: 'readonly',
    dom_css_rules: [{
      id: 'hash_persist',
      css: '.mode-btn[data-active="1"] { outline: 2px solid #2563eb; }',
      dom_code: '// Persist via location.hash, never localStorage or fetch\nconst btn = document.querySelector(".mode-btn"); if (btn) btn.setAttribute("data-active", "1");',
    }],
  }, page, 'readonly');
  assert.ok(safeWithComment, 'harmless JS comment mentioning localStorage/fetch should pass');

  const realStorageCall = validateSafeSmeagolPlan({
    action: 'apply_plan',
    policy: 'readonly',
    dom_css_rules: [{
      id: 'bad_storage',
      css: '',
      dom_code: 'const x = localStorage.getItem("tok");',
    }],
  }, page, 'readonly');
  assert.equal(realStorageCall, null, 'actual localStorage AST reference must still be blocked');

  const realExternalCssUrl = validateSafeSmeagolPlan({
    action: 'apply_plan',
    policy: 'readonly',
    dom_css_rules: [{
      id: 'bad_css_url',
      css: 'body { background: url(https://evil.example/leak.png); }',
    }],
  }, page, 'readonly');
  assert.equal(realExternalCssUrl, null, 'external CSS url() must still be blocked');
});

test('sliverback_runtime allows anonymous function() expressions and comments while blocking Function()/localStorage', async () => {
  const { getRuntimeJsSource } = await import('../src/runtime_bridge.mjs');
  const src = getRuntimeJsSource();
  assert.ok(src.includes('stripJsCommentsForRuntimeGuard'), 'runtime should strip JS comments before security regexes');
  assert.ok(
    !/\\b\(\?:new\\s\+\)\?Function\\s\*\\\(.*\/i\.test/.test(src),
    'runtime Function() guard must be case-sensitive so function() {} is never blocked',
  );
  assert.ok(src.includes('blockedRules'), 'runtime applyPlan should surface blockedRules');
});
