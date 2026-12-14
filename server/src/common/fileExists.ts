import { access } from "node:fs/promises";

/** True when the path can be accessed; never throws. */
export const fileExists = (filePath: string): Promise<boolean> =>
  access(filePath).then(
    () => true,
    () => false,
  );
