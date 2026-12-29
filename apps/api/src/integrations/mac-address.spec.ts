import { normalizeMacAddress, pickMacAdoptionMatches } from './mac-address.js';

describe('normalizeMacAddress', () => {
  it.each([
    ['AA:BB:CC:DD:EE:FF'],
    ['aa:bb:cc:dd:ee:ff'],
    ['aa-bb-cc-dd-ee-ff'],
    ['AA-BB-CC-DD-EE-FF'],
    ['aabb.ccdd.eeff'],
    ['AABB.CCDD.EEFF'],
    ['AABBCCDDEEFF'],
    ['  aa:bb:cc:dd:ee:ff  '],
    ['\taa-bb-cc-dd-ee-ff\n'],
  ])('normalises %j to the bare lowercase hex form', (raw) => {
    expect(normalizeMacAddress(raw)).toBe('aabbccddeeff');
  });

  it('accepts a mix of separators on one value', () => {
    expect(normalizeMacAddress('aa:bb-cc.dd:ee-ff')).toBe('aabbccddeeff');
  });

  it.each([
    ['too short', 'aa:bb:cc:dd:ee'],
    ['too long', 'aa:bb:cc:dd:ee:ff:00'],
    ['non-hex digit', 'aa:bb:cc:dd:ee:zz'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['a device name', 'Switch-01'],
    ['a number', 123],
    ['null', null],
    ['undefined', undefined],
    ['an object', { mac: 'aa:bb:cc:dd:ee:ff' }],
  ])('returns null for %s', (_label, raw) => {
    expect(normalizeMacAddress(raw)).toBeNull();
  });
});

describe('pickMacAdoptionMatches', () => {
  const rows = [
    { id: 'asset-upper', value: 'AA-BB-CC-DD-EE-FF' },
    { id: 'asset-other', value: '11:22:33:44:55:66' },
    { id: 'asset-name', value: 'Switch 01' },
    { id: 'asset-null', value: null },
    { id: 'asset-dots', value: 'aabb.ccdd.eeff' },
  ];

  it('returns every row whose MAC equals the incoming MAC after normalisation', () => {
    expect(pickMacAdoptionMatches(rows, 'aa:bb:cc:dd:ee:ff')).toEqual(['asset-upper', 'asset-dots']);
  });

  it('returns one id when a single asset holds the MAC', () => {
    expect(pickMacAdoptionMatches(rows.slice(1), '11-22-33-44-55-66')).toEqual(['asset-other']);
  });

  it('returns nothing when the incoming value is not a MAC', () => {
    expect(pickMacAdoptionMatches(rows, 'not-a-mac')).toEqual([]);
  });

  it('never matches a row whose value is not a MAC, even when it contains the same digits', () => {
    expect(pickMacAdoptionMatches([{ id: 'x', value: 'aabbccddeef' }], 'aa:bb:cc:dd:ee:ff')).toEqual([]);
  });
});
