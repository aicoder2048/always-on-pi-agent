import { delimiter, isAbsolute } from "node:path";

/** 传给外部命令的 PATH，去掉相对路径。 */
export const absolutePath = () =>
  (process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(delimiter).filter(isAbsolute).join(delimiter);
