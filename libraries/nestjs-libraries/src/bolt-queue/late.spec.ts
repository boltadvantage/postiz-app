import { lateMinutes, serialize } from './late';

describe('lateMinutes', () => {
  it('defaults to two hours', () => {
    expect(lateMinutes(undefined)).toBe(120);
    expect(lateMinutes('')).toBe(120);
    expect(lateMinutes('abc')).toBe(120);
  });
  it('reads the setting, 0 turns it off', () => {
    expect(lateMinutes('45')).toBe(45);
    expect(lateMinutes('0')).toBe(0);
    expect(lateMinutes('-5')).toBe(120);
  });
});

describe('serialize', () => {
  it('runs one key at a time, in order', async () => {
    const seen: string[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      serialize('a', async () => { seen.push('1 start'); await wait(20); seen.push('1 end'); }),
      serialize('a', async () => { seen.push('2 start'); seen.push('2 end'); }),
    ]);
    expect(seen).toEqual(['1 start', '1 end', '2 start', '2 end']);
  });
  it('keeps going after a failure', async () => {
    await expect(serialize('b', async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(serialize('b', async () => 'ok')).resolves.toBe('ok');
  });
});
