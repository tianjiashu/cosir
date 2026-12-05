import { HostPlatform } from "./host-platform";

/** macOS 与 Linux 共有的 POSIX 事实：路径、进程组。 */
export abstract class PosixPlatform extends HostPlatform {
  readonly pathSyntax = "posix";
  readonly runsExecutableWithoutExtension = true;
  readonly conPty = false;
  readonly processTree = "process-group";
}
