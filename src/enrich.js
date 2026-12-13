// Fields derived at read time from stored data, so they apply to every item, old and new, in both
// backends, without a schema change. They are hints from the title and URL, not facts.

// First match wins: an "answer key" notice usually also says "result", a "city intimation"
// usually also says "exam", so the narrower kinds come first.
const KIND_RULES = [
  ['answer-key', /answer\s*-?\s*keys?|response\s+sheets?|objection/i],
  ['admit-card', /admit\s*-?\s*cards?|hall\s*-?\s*tickets?|call\s*-?\s*letters?|interview\s+letters?|e-?admit|city\s+(?:intimation|details|slip)|exam\s+city|intimation\s+slip/i],
  ['result', /\bresults?\b|merit\s+list|select(?:ion|ed)\s+list|cut\s*-?\s*off|score\s*-?\s*cards?|final\s+selection|short\s*-?\s*listed|marks\s+of/i],
  ['exam-date', /exam(?:ination)?\s+(?:dates?|schedule|calendar|programme)|time\s*-?\s*table|date\s*-?\s*sheet|\bschedule\b|postpone|re-?schedul/i],
  ['syllabus', /syllabus|exam(?:ination)?\s+pattern|scheme\s+of\s+exam/i],
  ['recruitment', /recruit|vacanc|online\s+form|apply\s+online|notification|advertisement|\badvt\b|registration|application\s+form|walk\s*-?\s*in|engagement|\bposts?\b/i],
];

export const KINDS = ['recruitment', 'admit-card', 'result', 'answer-key', 'exam-date', 'syllabus', 'notice'];

export function noticeKind(title, noticeType = null) {
  const text = `${title ?? ''} ${noticeType ?? ''}`;
  for (const [kind, pattern] of KIND_RULES) if (pattern.test(text)) return kind;
  return 'notice';
}

export function linkType(url) {
  try {
    return /\.pdf$/i.test(new URL(url).pathname) ? 'pdf' : 'page';
  } catch {
    return 'page';
  }
}

export function withDerivedFields(item) {
  return { ...item, kind: noticeKind(item.title, item.noticeType), linkType: linkType(item.url) };
}
