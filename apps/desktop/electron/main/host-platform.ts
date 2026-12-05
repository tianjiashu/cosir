import { HostPlatform } from "../shared/host-platform";

const platform = HostPlatform.of(process.platform);

/**
 * main 进程的当前平台：main 里唯一读 `process.platform` 的地方。取函数而不是常量，测试 mock 本模块即可切平台，
 * 不改写 `process.platform`。平台事实与未知平台的归属见 `HostPlatform`。
 */
export function currentPlatform(): HostPlatform {
  return platform;
}
