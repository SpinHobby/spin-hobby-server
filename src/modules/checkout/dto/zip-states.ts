/*
 * The states a US ZIP code can be in, by its first three digits (the Postal Service's three-digit
 * prefixes), with the prefixes outside a state's main block (Fishers Island, NY is 06390) and
 * those whose post offices also serve homes across a state line. A prefix listed for no state
 * (military mail, the territories, new ones) is not judged: an address is refused only when it
 * clearly contradicts itself. The same table is in the website (spin-hobby,
 * src/v3/checkout/zipStates.ts): change both together.
 */
const ZIP_PREFIXES: Record<string, string> = {
  AL: '319 350-352 354-369 388',
  AK: '995-999',
  AZ: '845 850-853 855-857 859-860 863-865 873',
  AR: '387 657 716-729 755',
  CA: '889-890 894 900-908 910-928 930-961 976',
  CO: '800-816 820',
  CT: '060-069',
  DE: '197-199',
  DC: '200 202-205 569',
  FL: '320-339 341-342 344 346-347 349',
  GA: '300-319 398-399',
  HI: '967-968',
  ID: '598 821 831-838 898 979 991',
  IL: '600-620 622-629 636',
  IN: '460-479',
  IA: '500-516 520-528 560-562 570',
  KS: '660-662 664-679 683 689 737 739 807',
  KY: '380 400-418 420-427',
  LA: '700-701 703-708 710-714 717',
  ME: '035 039-049',
  MD: '205-212 214-219',
  MA: '010-028 055',
  MI: '480-499 545',
  MN: '513 550-551 553-567 570 580 582',
  MS: '386-397',
  MO: '516 525-526 630-631 633-641 644-658 726',
  MT: '577 586 590-599 821 828',
  NE: '515-516 570 665 680-681 683-693 807 820',
  NV: '833 840 889-891 893-895 897-898 961',
  NH: '030-038',
  NJ: '070-089',
  NM: '798-799 811 865 870-871 873-875 877-884',
  NY: '005 063 100-149',
  NC: '270-289',
  ND: '567 574 576 580-588 592',
  OH: '430-459',
  OK: '679 730-731 734-741 743-749',
  OR: '970-979 993',
  PA: '150-196',
  RI: '028-029',
  SC: '290-299',
  SD: '510 561-562 570-577 580 584-586 687 692-693 827',
  TN: '370-385 422 723',
  TX: '718 733 739 750-799 880 882 884-885',
  UT: '813 829 833 840-847 860',
  VT: '050-054 056-059',
  VA: '201 205 220-247',
  WA: '838 980-986 988-994',
  WV: '201 246-268',
  WI: '530-532 534-535 537-549',
  WY: '577 820-831 834',
};

const statesByPrefix = new Map<string, string[]>();
for (const [state, prefixes] of Object.entries(ZIP_PREFIXES))
  for (const range of prefixes.split(' ')) {
    const [first, last = first] = range.split('-').map(Number) as [number, number?];
    for (let n = first; n <= last; n++) {
      const prefix = String(n).padStart(3, '0');
      statesByPrefix.set(prefix, [...(statesByPrefix.get(prefix) ?? []), state]);
    }
  }

/** The states a ZIP code can be in; undefined when its prefix isn't known. */
export const statesOfZip = (zip: string): string[] | undefined =>
  statesByPrefix.get(zip.slice(0, 3));
