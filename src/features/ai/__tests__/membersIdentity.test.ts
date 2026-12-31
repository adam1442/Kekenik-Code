import { afterEach, describe, expect, it } from 'vitest';
import { ctxAt } from '@/features/smartcomplete/__tests__/ghostHarness';
import { setListSink, smartRankHook } from '@/features/smartcomplete/hook';
import type { CompletionContext } from '@/features/smartcomplete/ghost/types';
import { unknownMember } from '../postprocess';
import { RoslynMembers } from '../sources/members';

const doc = (type: string, typed = 'Ad') => `public class A\n{\n    void Run(${type} items)\n    {\n        items.${typed}|\n    }\n}\n`;
const LINE = '        items.';
const modelOf = (id: string, text: string) => ({ id, getVersionId: () => 1, getLineContent: (n: number) => text.split('\n')[n - 1], getValue: () => text });
const ctxOf = (src: string, docId?: string): CompletionContext => { const c = ctxAt(src); if (docId) c.docId = docId; c.text = src.replace('|', ''); return c; };

afterEach(() => setListSink(null));

// ── SC-21: a Roslyn member list is bound to its document and to the text it was made for ─────────────────────────────
describe('SC-21 RoslynMembers identity', () => {
  const record = (m: RoslynMembers, id: string, src: string, labels: string[]) => {
    setListSink((l) => m.record(l));
    smartRankHook(modelOf(id, src.replace('|', '')), { lineNumber: 5, column: LINE.length + 1 }, labels.map((label) => ({ label })));
  };

  it('two documents with the same line number and the same text before the member never share a list', () => {
    const m = new RoslynMembers(() => 0);
    record(m, 'doc-A', doc('List<int>'), ['OnlyInDocumentA']);
    expect([...(m.at(ctxOf(doc('List<int>'), 'doc-A')) ?? [])]).toEqual(['OnlyInDocumentA']);
    expect(m.at(ctxOf(doc('List<int>'), 'doc-B'))).toBeNull();
    // the reported symptom: B's valid member must not be called unknown because of A's list
    const bad = unknownMember({ text: 'ValidInDocumentB', enclosingType: 'A', index: null, roslynMembersAtCaret: m.at(ctxOf(doc('List<int>'), 'doc-B')), afterDot: true });
    expect(bad).toBeFalsy();
    const badA = unknownMember({ text: 'ValidInDocumentB', enclosingType: 'A', index: null, roslynMembersAtCaret: m.at(ctxOf(doc('List<int>'), 'doc-A')), afterDot: true });
    expect(badA).toBeTruthy(); // for its own document the list still protects against made-up members
  });

  it('editing the receiver type on another line invalidates the list; typing the member name on the same line does not', () => {
    const m = new RoslynMembers(() => 0);
    record(m, 'doc-A', doc('List<int>'), ['Add', 'Count']);
    expect(m.at(ctxOf(doc('List<int>', 'Ad'), 'doc-A'))).not.toBeNull();
    expect(m.at(ctxOf(doc('List<int>', 'Add'), 'doc-A'))).not.toBeNull(); // same line, member name typed on
    expect(m.at(ctxOf(doc('HashSet<int>'), 'doc-A'))).toBeNull(); // receiver declared as another type now
    expect(m.at(ctxOf(`// edited\n${doc('List<int>')}`, 'doc-A'))).toBeNull();
  });

  it('a context without a document identity cannot consume a list that has one; a closed and reopened document (new id) cannot either', () => {
    const m = new RoslynMembers(() => 0);
    record(m, 'doc-A', doc('List<int>'), ['Add']);
    expect(m.at(ctxOf(doc('List<int>')))).toBeNull();
    expect(m.at(ctxOf(doc('List<int>'), 'doc-A#2'))).toBeNull();
  });

  it('legacy callers that pass no identity at all keep the old behaviour (same line, same prefix, fresh)', () => {
    const m = new RoslynMembers(() => 0);
    m.record({ line: 5, lineText: LINE, column: LINE.length + 1, labels: ['Add'] });
    expect(m.at(ctxAt(doc('List<int>')))).not.toBeNull();
  });
});
