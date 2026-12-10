import { PosixPlatform } from "./posix-platform";

/** Linux，也是未知 POSIX 平台的归宿（见 `HostPlatform.of`）。 */
export class LinuxPlatform extends PosixPlatform {
  static readonly instance = LinuxPlatform.enroll(new LinuxPlatform());

  readonly id = "linux";
  readonly primaryModifier = "ctrl";
  readonly variant = "linux";
  readonly shortcutJoiner = "+";
  readonly systemKeys = [
    "alt+f4", "alt+tab", "ctrl+alt+t", "ctrl+alt+delete", "ctrl+alt+arrowleft", "ctrl+alt+arrowright",
    "ctrl+alt+arrowup", "ctrl+alt+arrowdown",
  ];
  readonly menuMnemonics = true;
  /** 没有替代的窗口按钮，保留原生标题栏。 */
  readonly titleBar = "native";
  readonly trafficLights = null;
  readonly hasDock = false;
  readonly trayTemplateImage = false;
  readonly fileCapabilities = { quickLook: false, thumbnail: false, copyFiles: true };
  readonly gnomeCopiedFiles = true;
  readonly fileManagerName = null;
  readonly launchableExtensions: ReadonlySet<string> = new Set([".desktop", ".sh", ".run", ".appimage", ".jar"]);
  readonly dataRoot = "appData";
}
