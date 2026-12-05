/**
 * 平台族的装配入口，业务代码只从这里导入。基类先求值，各平台类定义时登记单例（`HostPlatform.enroll`）：
 * `host-platform.ts` 不能直接引用子类——子类 `extends` 基类，互相导入会在基类求值前定义子类而失败。
 */
export { HostPlatform } from "./host-platform";
export type { FileCapabilities, PlatformVariant, PlatformVariants, TitleBar } from "./host-platform";
import "./mac-platform";
import "./linux-platform";
import "./windows-platform";
