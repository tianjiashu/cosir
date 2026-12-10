import { PosixPlatform } from "./posix-platform";

export class MacPlatform extends PosixPlatform {
  static readonly instance = MacPlatform.enroll(new MacPlatform());

  readonly id = "darwin";
  readonly primaryModifier = "meta";
  readonly variant = "mac";
  readonly shortcutJoiner = "";
  readonly systemKeys = [
    "meta+w", "meta+tab", "meta+space", "ctrl+space", "meta+backquote", "meta+shift+3", "meta+shift+4", "meta+shift+5",
    "ctrl+arrowleft", "ctrl+arrowright", "ctrl+arrowup", "ctrl+arrowdown",
  ];
  readonly menuMnemonics = false;
  readonly titleBar = "mac-overlay";
  readonly trafficLights = { x: 20, y: 22, width: 52 };
  readonly hasDock = true;
  readonly trayTemplateImage = true;
  readonly fileCapabilities = { quickLook: true, thumbnail: true, copyFiles: true };
  readonly gnomeCopiedFiles = false;
  readonly fileManagerName = "访达";
  readonly launchableExtensions: ReadonlySet<string> = new Set([
    ".app", ".command", ".tool", ".terminal", ".sh", ".workflow", ".action", ".fileloc", ".inetloc",
    ".pkg", ".mpkg", ".prefpane", ".saver", ".jar",
  ]);
  readonly dataRoot = "home";
}
