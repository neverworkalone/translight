import {describe, expect, it, vi} from 'vitest';
import {matchInlineLinks} from '../src/content/inline-link-matches.js';

describe('matchInlineLinks', () => {
  it('returns exact UTF-16 ranges in link order even if the translated phrases swap places', () => {
    const sentence = '📜 가입하기 전에 정책을 읽어 보세요.';
    const labels = ['정책을 읽어 보세요', '가입하기', '정책을  읽어 보세요', ''];
    const ranges = matchInlineLinks(sentence, labels);
    expect(ranges.map((range) => range && sentence.slice(range.start, range.end)))
      .toEqual(['정책을 읽어 보세요', '가입하기', null, null]);
  });

  it('rejects repeated occurrences, including overlapping occurrences and shared suffixes', () => {
    expect(matchInlineLinks('가가가 전체 정책과 정책', ['가가', '전체 정책', '정책']))
      .toEqual([null, {start: 4, end: 9}, null]);
  });

  it('rejects all colliding links and retains adjacent, unambiguous ranges', () => {
    expect(matchInlineLinks('가나다라마바사아자', ['가나', '나다', '다라', '마', '바', '사', '사', '아자', '자']))
      .toEqual([null, null, null, {start: 4, end: 5}, {start: 5, end: 6}, null, null, null, null]);
  });

  it.each([64, 128])('bounds scanned characters for %i reordered labels', (count) => {
    const labels = Array.from({length: count}, (_, i) => '정책' + String(i).padStart(3, '0'));
    const sentence = labels.toReversed().join(' ');
    const size = sentence.length + labels.join('').length;
    let scanned = 0;
    const iterate = String.prototype[Symbol.iterator];
    const iterator = vi.spyOn(String.prototype, Symbol.iterator).mockImplementation(function* () {
      for (const character of iterate.call(this)) {
        scanned += character.length;
        yield character;
      }
    });
    let ranges;
    try {
      ranges = matchInlineLinks(sentence, labels);
    } finally {
      iterator.mockRestore();
    }
    expect(ranges.map(({start, end}) => sentence.slice(start, end))).toEqual(labels);
    expect(scanned).toBeGreaterThanOrEqual(sentence.length);
    expect(scanned).toBeLessThanOrEqual(size);
  });
});
