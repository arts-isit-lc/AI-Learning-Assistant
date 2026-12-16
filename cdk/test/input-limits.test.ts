/**
 * Security review L10: the student, instructor and admin Lambdas refuse
 * oversized text before any route runs (lambda/lib/inputLimits.js).
 */
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const limits = require('../lambda/lib/inputLimits.js');
const { oversizedField, NAME_MAX, FILE_NAME_MAX, PROMPT_MAX, QUERY_VALUE_MAX, LIST_MAX_ITEMS } = limits;

const event = (query: Record<string, string> = {}, body?: unknown) => ({
  queryStringParameters: query,
  body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
});

describe('oversizedField', () => {
  it('accepts values at the limits the UI already enforces', () => {
    expect(
      oversizedField(
        event(
          { course_name: 'a'.repeat(50), session_name: 'a'.repeat(100), course_id: 'x' },
          { prompt: 'p'.repeat(1000), module_name: 'm'.repeat(100), key_topics: ['t'] }
        )
      )
    ).toBeNull();
  });

  it('accepts values exactly at each limit', () => {
    expect(
      oversizedField(
        event(
          { module_name: 'a'.repeat(NAME_MAX), file_name: 'f'.repeat(FILE_NAME_MAX), search: 's'.repeat(QUERY_VALUE_MAX) },
          { module_prompt: 'p'.repeat(PROMPT_MAX), key_topics: Array(LIST_MAX_ITEMS).fill('t'.repeat(NAME_MAX)) }
        )
      )
    ).toBeNull();
  });

  it.each([
    ['session_name', event({ session_name: 'a'.repeat(NAME_MAX + 1) })],
    ['file_name', event({ file_name: 'a'.repeat(FILE_NAME_MAX + 1) })],
    ['search', event({ search: 'a'.repeat(QUERY_VALUE_MAX + 1) })],
    ['concept_name', event({}, { concept_name: 'a'.repeat(NAME_MAX + 1) })],
    ['prompt', event({}, { prompt: 'a'.repeat(PROMPT_MAX + 1) })],
    ['system_prompt', event({}, { system_prompt: 'a'.repeat(PROMPT_MAX + 1) })],
    ['metadata', event({}, { metadata: 'a'.repeat(5001) })],
    ['key_topics', event({}, { key_topics: Array(LIST_MAX_ITEMS + 1).fill('t') })],
    ['key_topics', event({}, { key_topics: ['a'.repeat(NAME_MAX + 1)] })],
  ])('names %s when it is over its limit', (field, e) => {
    expect(oversizedField(e)).toBe(field);
  });

  it('leaves malformed JSON and empty events to the route', () => {
    expect(oversizedField(event({}, '{not json'))).toBeNull();
    expect(oversizedField({})).toBeNull();
    expect(oversizedField(undefined)).toBeNull();
  });
});

describe('handlers refuse oversized input before touching the database', () => {
  it.each([
    ['lambda/lib/studentFunction.js'],
    ['lambda/lib/instructorFunction.js'],
    ['lambda/adminFunction/adminFunction.js'],
  ])('%s checks oversizedField before initializing the connection', (rel) => {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const check = src.indexOf('oversizedField(event)');
    const connect = src.indexOf('await initializeConnection(');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(connect);
  });

  it("the admin Lambda's copy matches lambda/lib/inputLimits.js", () => {
    const shared = fs.readFileSync(path.join(__dirname, '../lambda/lib/inputLimits.js'), 'utf8');
    const copy = fs.readFileSync(path.join(__dirname, '../lambda/adminFunction/inputLimits.js'), 'utf8');
    const stripNote = (s: string) => s.replace(/^\/\*\*\n \* COPY of[\s\S]*?\n \*\n/, '/**\n');
    expect(stripNote(copy)).toBe(shared);
  });
});
