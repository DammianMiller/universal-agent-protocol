/**
 * Selects the descriptor I/O implementation. Linux retains the original proc-fd
 * path; other hosts use native dir_fd operations through the portable helper.
 */
let testPlatform: NodeJS.Platform | null = null;

/** Return true when descriptor operations must not use Linux proc-fd paths. */
export function usingPortableDescriptorFs(): boolean {
  return (testPlatform ?? process.platform) !== 'linux';
}

/**
 * Override the platform for focused tests, or pass null to restore auto-detection.
 * This executes the real portable backend; it does not mock filesystem behavior.
 */
export function setDescriptorFsPlatformForTests(platform: NodeJS.Platform | null): void {
  testPlatform = platform;
}
