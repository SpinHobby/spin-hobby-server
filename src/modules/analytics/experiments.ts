/**
 * Tests on real traffic: the website gives each browser tab one of two versions at random (spin-hobby src/lib/experiments.ts), and the
 * funnel steps are also counted per test and version. Version a is the shop as it was, b the change being tried.
 */
export const TRAFFIC_TESTS = ['box_art', 'banner_rotation'] as const;
export type TrafficTest = (typeof TRAFFIC_TESTS)[number];
export const TEST_VERSIONS = ['a', 'b'] as const;
export type TestVersion = (typeof TEST_VERSIONS)[number];

export interface TestGroup {
  test: TrafficTest;
  version: TestVersion;
}

/**
 * The tests a batch was sent from, `{ box_art: "a", banner_rotation: "b" }`. A test or version the server does not know is left out
 * on its own, and anything else counts as none: the batch's steps still count.
 */
export function parseTests(value: unknown): TestGroup[] {
  if (!value || typeof value !== 'object') return [];
  const sent = value as Record<string, unknown>;
  return TRAFFIC_TESTS.flatMap((test) => {
    const version = TEST_VERSIONS.find((v) => v === sent[test]);
    return version ? [{ test, version }] : [];
  });
}
