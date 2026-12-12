/** A reviewed source archive can precede a reviewed console build for a new release. */
export function resolveSourceAcquisition(acquisition, { version, sourceReference }) {
  // Protected setup knows only the tag. Later steps also know the product version,
  // which can differ from a calendar-based tag. Never mix two releases' inputs.
  for (const [release, archive] of Object.entries(acquisition.archiveOnlyReleases ?? {})) {
    if (version !== release && sourceReference !== archive.tag) continue;
    if ((version && version !== release) || (sourceReference && sourceReference !== archive.tag)) {
      throw new Error('source reference differs from the reviewed archive release');
    }
    return {
      sourceArchive: { ...acquisition.sourceArchive, rootFiles: archive.rootFiles, sha256: archive.sha256 },
    };
  }
  return acquisition;
}

export function reviewedInstalledConsole(acquisition, release) {
  const { installedConsole } = resolveSourceAcquisition(acquisition, release);
  if (!installedConsole) {
    throw new Error(`no reviewed installed-console policy for ${release.version ?? release.sourceReference}`);
  }
  return installedConsole;
}
