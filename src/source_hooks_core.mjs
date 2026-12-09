// Pure-JS source hook splicing (zero Node built-ins; safe in Node, browsers, and edge workers).
// Resolve all edits before compiling or publishing any overrides.

function computeLineSpans(source) {
  const spans = [];
  let pos = 0;
  while (pos <= source.length) {
    const nl = source.indexOf('\n', pos);
    if (nl < 0) {
      spans.push({ start: pos, end: source.length, text: source.slice(pos).replace(/\r$/, '') });
      break;
    }
    spans.push({ start: pos, end: nl, text: source.slice(pos, nl).replace(/\r$/, '') });
    pos = nl + 1;
  }
  return spans;
}

function findUniqueNormalizedSpan(source, rawFind) {
  const candidates = [rawFind];
  if (!rawFind.includes('\n') && rawFind.includes('\\n')) {
    candidates.push(rawFind.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t'));
  }
  for (const cand of candidates) {
    const normCand = cand.replace(/\r\n/g, '\n');
    // 1. Exact check for unescaped candidate
    if (cand !== rawFind) {
      const exactIdx = source.indexOf(normCand);
      if (exactIdx >= 0) {
        if (source.indexOf(normCand, exactIdx + 1) >= 0) return { kind: 'ambiguous_source_text' };
        return { start: exactIdx, end: exactIdx + normCand.length, matchMode: 'unescaped_exact' };
      }
    }
    // 2. Whitespace-trimmed contiguous line-block match (must be unique!)
    const findLines = normCand.split('\n').map((l) => l.trim());
    while (findLines.length > 1 && findLines[0] === '') findLines.shift();
    while (findLines.length > 1 && findLines[findLines.length - 1] === '') findLines.pop();
    if (!findLines.length || findLines.every((l) => !l)) continue;
    const srcSpans = computeLineSpans(source);
    const matches = [];
    for (let i = 0; i <= srcSpans.length - findLines.length; i++) {
      let ok = true;
      for (let j = 0; j < findLines.length; j++) {
        if (srcSpans[i + j].text.trim() !== findLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push({ start: srcSpans[i].start, end: srcSpans[i + findLines.length - 1].end });
      }
    }
    if (matches.length === 1) {
      return { start: matches[0].start, end: matches[0].end, matchMode: 'whitespace_normalized' };
    }
    if (matches.length > 1) {
      return { kind: 'ambiguous_source_text' };
    }
  }
  return { kind: 'source_text_not_found' };
}

export function resolveHookSplice(source, hook) {
  if (typeof source !== 'string' || !hook || typeof hook !== 'object') {
    return { ok: false, kind: 'invalid_source_hook' };
  }
  if (typeof hook.find === 'string' && hook.find && typeof hook.replace === 'string') {
    const start = source.indexOf(hook.find);
    if (start >= 0) {
      if (source.indexOf(hook.find, start + 1) >= 0) return { ok: false, kind: 'ambiguous_source_text' };
      return {
        ok: true,
        start,
        end: start + hook.find.length,
        edited: source.slice(0, start) + hook.replace + source.slice(start + hook.find.length),
        matchMode: 'exact',
      };
    }
    const norm = findUniqueNormalizedSpan(source, hook.find);
    if (typeof norm.start === 'number') {
      const replacement =
        norm.matchMode === 'unescaped_exact' && !hook.replace.includes('\n') && hook.replace.includes('\\n')
          ? hook.replace.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
          : hook.replace;
      return {
        ok: true,
        start: norm.start,
        end: norm.end,
        edited: source.slice(0, norm.start) + replacement + source.slice(norm.end),
        matchMode: norm.matchMode,
      };
    }
    return { ok: false, kind: norm.kind || 'source_text_not_found' };
  }
  if (
    !hook.find &&
    Number.isInteger(hook.start_line) &&
    Number.isInteger(hook.end_line) &&
    typeof hook.replace === 'string'
  ) {
    const spans = computeLineSpans(source);
    if (hook.start_line < 1 || hook.end_line < hook.start_line || hook.end_line > spans.length) {
      return { ok: false, kind: 'invalid_line_range' };
    }
    const start = spans[hook.start_line - 1].start;
    const end = spans[hook.end_line - 1].end;
    return {
      ok: true,
      start,
      end,
      edited: source.slice(0, start) + hook.replace + source.slice(end),
      matchMode: 'line_range',
    };
  }
  if (!hook.find && typeof hook.append === 'string' && hook.append) {
    const start = source.length;
    const suffix = '\n' + hook.append + '\n';
    return {
      ok: true,
      start,
      end: start,
      edited: source + suffix,
      matchMode: 'append',
    };
  }
  return { ok: false, kind: 'invalid_source_hook' };
}

export function applyHealedSourceHooks(baseFiles, hooks) {
  const editedFiles = { ...baseFiles };
  for (const [index, hook] of hooks.entries()) {
    const file = hook?.virtual_path || hook?.file;
    const diagnostic = (kind) => ({ ok: false, diagnostics: [{ index, file, kind }] });
    if (typeof file !== 'string' || !Object.hasOwn(editedFiles, file) || typeof editedFiles[file] !== 'string') {
      return diagnostic('unknown_virtual_path');
    }
    const res = resolveHookSplice(editedFiles[file], hook);
    if (!res.ok) return diagnostic(res.kind);
    editedFiles[file] = res.edited;
  }
  return { ok: true, editedFiles };
}
