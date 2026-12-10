import { HostPlatform } from "./host-platform";

export class WindowsPlatform extends HostPlatform {
  static readonly instance = WindowsPlatform.enroll(new WindowsPlatform());

  readonly id = "win32";
  readonly pathSyntax = "windows";
  readonly primaryModifier = "ctrl";
  readonly variant = "other";
  readonly shortcutJoiner = "+";
  readonly systemKeys = ["alt+f4", "alt+tab", "ctrl+escape"];
  readonly menuMnemonics = true;
  readonly titleBar = "windows-overlay";
  readonly trafficLights = null;
  readonly hasDock = false;
  readonly trayTemplateImage = false;
  readonly fileCapabilities = { quickLook: false, thumbnail: true, copyFiles: true };
  readonly gnomeCopiedFiles = false;
  readonly fileManagerName = "资源管理器";
  readonly launchableExtensions: ReadonlySet<string> = new Set([
    ".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".msi", ".msp",
    ".scr", ".hta", ".cpl", ".msc", ".reg", ".lnk", ".url", ".pif", ".jar", ".appref-ms", ".application",
  ]);
  readonly runsExecutableWithoutExtension = false;
  readonly conPty = true;
  readonly processTree = "job-object";
  readonly dataRoot = "home";
}
