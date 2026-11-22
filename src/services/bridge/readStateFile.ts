import fs from "node:fs/promises";

/** A missing directory entry is the only empty state. */
export async function readStateFile(filePath: string, label: string): Promise<string | null> {
  try {
    const entry = await fs.lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (entry === null) return null;
    if (!entry.isFile()) throw new Error("Expected a regular file");
    return await fs.readFile(filePath, "utf8");
  } catch {
    throw new Error(`Could not read ${label}`);
  }
}
