/** What an export leaves free on a volume it fills, and how that is asked. */

/** What is free on the volume that holds `folder`, in bytes; undefined where it does not say. */
export async function freeSpaceOf(fs: Pick<typeof import('node:fs'), 'promises'>, folder: string): Promise<number | undefined> {
  try {
    const { bavail, bsize } = await fs.promises.statfs(folder);
    return bavail * bsize;
  } catch {
    return undefined;
  }
}

/** What an export leaves of the `free` bytes a volume had when it began to fill it: 64 MiB, or a tenth where that is less. */
export const freeSpaceReserve = (free: number): number => Math.min(64 * 1024 * 1024, free / 10);
