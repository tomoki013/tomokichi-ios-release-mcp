const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isValidSemver(version: string): boolean {
  return SEMVER_RE.test(version);
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function tagForVersion(version: string): string {
  return `v${version}`;
}

/** `v1.4.0` -> `1.4.0`; anything else -> null. */
export function versionFromTag(tag: string): string | null {
  return tag.startsWith('v') && isValidSemver(tag.slice(1)) ? tag.slice(1) : null;
}

/** Highest `vX.Y.Z` tag in the list, or null when none of them is a production tag. */
export function highestVersionTag(tags: string[]): string | null {
  const versions = tags.map(versionFromTag).filter((v): v is string => v !== null);
  versions.sort(compareSemver);
  const highest = versions.at(-1);
  return highest ? tagForVersion(highest) : null;
}
