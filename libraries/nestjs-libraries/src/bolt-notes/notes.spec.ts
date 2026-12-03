import { cleanNote, NOTE_MAX } from './notes.service';

describe('cleanNote', () => {
  it('trims and normalizes line breaks', () => {
    expect(cleanNote('  check with Eric\r\nfirst  ')).toBe('check with Eric\nfirst');
  });
  it('treats nothing as empty', () => {
    expect(cleanNote(undefined)).toBe('');
    expect(cleanNote(null)).toBe('');
    expect(cleanNote('   ')).toBe('');
  });
  it('caps the length', () => {
    expect(cleanNote('x'.repeat(NOTE_MAX + 10)).length).toBe(NOTE_MAX);
  });
});
