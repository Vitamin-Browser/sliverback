#!/usr/bin/env node
/**
 * Shared DOM & accessibility observation collector (`src/browser_observation_collector.mjs`).
 *
 * Defines the single structured page-observation schema (`browser_observation_v1`) that the Sliverback
 * browser driver (`src/browser_driver.mjs`) produces and formats for agents, so every code path
 * (ephemeral sessions, persistent sessions, trace recording/replay, downstream browser extensions)
 * sees identical observations.
 *
 * The implementation lives ONCE, in the browser-safe classic script
 * `extensions/shared/sliverback_observation_core.js` (package export `sliverback/observation-core`),
 * which extension content scripts load directly. This module is the Node adapter over that file:
 * it evaluates it for the pure helpers and embeds its text in `COLLECT_OBSERVATION_PAGE_FN_SOURCE`,
 * so CDP and BiDi evaluation run exactly the code a content script runs.
 *
 * Exports:
 *   - `COLLECT_OBSERVATION_PAGE_FN_SOURCE`: Pure self-contained JS function source runnable inside any
 *     browser page, content script, CDP `Runtime.evaluate`, or WebDriver BiDi `script.evaluate`.
 *   - `AUDIT_A11Y_PAGE_FN_SOURCE`: Pure self-contained JS function source running `auditPageAccessibility`.
 *   - `formatObservationForPrompt(obs, { maxChars = 4200, maxElements = 60 })`: Compact, high-signal
 *     prompt representation with route, viewport, frames, diagnostics, and semantic interactive elements
 *     (strictly filtering noisy hashed CSS-in-JS class dumps, rendering compact `data-*` attrs, and
 *     deduplicating repeated identical siblings).
 *   - `isHashedCssClass(cls)`: Utility to detect Emotion/StyleX/CSS-Modules/styled-components hashed classes.
 *   - `OBSERVATION_CORE_SOURCE`: the classic-script text, for embedders that inject it themselves.
 */

import { readFileSync } from 'node:fs';

export const OBSERVATION_CORE_SOURCE = readFileSync(
  new URL('../extensions/shared/sliverback_observation_core.js', import.meta.url),
  'utf8',
);

// The classic script publishes onto `globalThis`; hand it a private object so Node's global stays clean.
function loadCore(source) {
  const sandbox = {};
  new Function('globalThis', source)(sandbox);
  return sandbox.SliverbackObservationCore;
}

const core = loadCore(OBSERVATION_CORE_SOURCE);

export const HASHED_CSS_CLASS_PATTERNS = core.HASHED_CSS_CLASS_PATTERNS;
export const isHashedCssClass = core.isHashedCssClass;
export const formatObservationForPrompt = core.formatObservationForPrompt;
export const auditPageAccessibility = core.auditPageAccessibility;

/**
 * Pure JS function expression source string runnable inside ANY browser page / content script / CDP evaluate.
 * Usage inside browser evaluate: `(${COLLECT_OBSERVATION_PAGE_FN_SOURCE})({ maxElements: 60 })`
 * The core runs against a throwaway namespace object, so evaluating it never touches the page's globals.
 */
export const COLLECT_OBSERVATION_PAGE_FN_SOURCE = `(function collectBrowserObservation(opts) {
  var ns = {};
  (function (globalThis) {
${OBSERVATION_CORE_SOURCE}
  })(ns);
  return ns.SliverbackObservationCore.collectBrowserObservation(opts);
})`;

/**
 * Pure JS function expression source string running `auditPageAccessibility(maxIssues, opts)` inside any browser page.
 */
export const AUDIT_A11Y_PAGE_FN_SOURCE = `(function auditPageAccessibility(maxIssues, opts) {
  var ns = {};
  (function (globalThis) {
${OBSERVATION_CORE_SOURCE}
  })(ns);
  return ns.SliverbackObservationCore.auditPageAccessibility(maxIssues, opts);
})`;
