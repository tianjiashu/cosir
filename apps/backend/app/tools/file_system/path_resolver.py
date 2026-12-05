"""文件工具的路径安全解析器（PathResolver）：Agent 文件工具共用的唯一路径拦截入口。

设计边界：
- 只解析与拦截路径，不读不写文件。
- 两个入口，均返回 ``(Path | None, str)`` 二元组，错误为面向模型的英文短句：
  - ``resolve_for_write``：写/改等破坏性工具。相对路径按工作区根解析，目标必须落在可写根内
    （未收窄的 Session 即工作区根，见 ``core.permission.writable_root``），拒绝 workspace
    ``.cosir`` 保留区、设备与受保护路径，没有放行开关。
  - ``resolve_for_read``：读一份文件或一个范围（``read_file``、``search_content``、``find_files``、交付、
    浏览器上传；目标可以是目录）。不强制 containment，拒绝设备、伪文件与禁读的受保护路径；
    从上层目录遍历时跳过受保护子树由搜索遍历负责（``search/file_walker``）。
- 受保护路径的事实源是 ``app.core.permission.protected_paths``；读写两侧只在这两个入口消费。
- 开头的 ``~`` 是用户主目录（模型沿用 shell 写法，配置页也这样显示位置），两个入口在解析前统一展开；
  ``Path`` 本身不展开它，曾把 ``~/x`` 当作工作区下名为 ``~`` 的目录（写入因此落进工作区）。``~user``、
  环境变量写法不展开，照常按相对路径处理。前端链接解析遵守同一约定（``lib/links/resolve-link.ts``）。
- 设备与伪文件的判定规则在 ``app.core.permission.device_files``（界面读取共用），两个入口都在解析链接**之前**
  按拼好的绝对路径判一次：Windows 解析链接会打开目标，POSIX 的判定自己跟随链接。
- 后端自行拼出的内部落盘路径（工具产物）不经本解析器，越界防护由 ``atomic_write_text`` 的
  ``containment_root`` 承担。
"""

from pathlib import Path

from app.common.config.logging.logger import log
from app.core.permission.device_files import DeviceFiles
from app.core.permission.protected_paths import ProtectedPaths
from app.common.host_platform import HostPlatform
from app.common.path.file_identity import RootDirectory
from app.common.path.relative_path import has_nul
from app.common.path.workspace_cosir import is_in_workspace_cosir


class PathResolver:
    """解析模型给的路径并拦截设备、伪文件与受保护路径，按写、读两种入口提供（见模块说明）。

    参数:
        workspace_root: 工作区根；相对路径按它解析，写入的可写根默认也是它。

    异常:
        初始化阶段不主动抛出业务异常。

    副作用:
        仅保存项目根目录路径；不读取、不写入文件。
    """

    def __init__(
        self,
        workspace_root: str | Path,
        writable_root: str | Path | None = None,
        scratch_dir: str | Path | None = None,
    ) -> None:
        """固化工作区根、可写根与本会话临时目录；不读文件系统。

        ``writable_root`` 与 ``scratch_dir`` 只有写入口用，读类工具不传：``writable_root`` 缺省即工作区根；
        ``scratch_dir`` 是写入的第二个合法区域（本会话的临时目录，见 ``session_scratch_dir``），缺省没有。
        """

        self.workspace_root = Path(workspace_root)
        self.writable_root = self.workspace_root if writable_root is None else Path(writable_root)
        self.scratch_dir = None if scratch_dir is None else Path(scratch_dir)

    def resolve_for_write(self, path: str) -> tuple[Path | None, str]:
        """解析写入目标：相对路径按工作区根解析，目标须在可写根内或本会话临时目录内，并拒绝设备、保留区与受保护路径。

        返回 ``(resolved_path, "")`` 或 ``(None, error)``，``error`` 为面向模型的英文短句；不向上抛出。
        包含判定按文件身份（``RootDirectory``）：链接、``..`` 先解析，大小写与 firmlink 写法不影响结论，
        指向边界外的链接因此被拒。

        两个合法写入区互不相干：临时目录在系统 ``.cosir`` 下、不在工作区里，命中它就只剩受保护路径一道
        判定（``own_scratch`` 放行本会话、别的会话仍拒），工作区的可写根与保留区规则不适用。
        """

        input_error = self._validate_path(path)
        if input_error:
            return None, input_error
        try:
            workspace = RootDirectory.at(self.workspace_root)
            raw = self._expand_home(path)
            target = raw if raw.is_absolute() else workspace.path / raw
            if DeviceFiles.current().reaches_device(target):
                return None, self._device_denial(path)
            resolved = target.resolve()
            if self._in_scratch(resolved):
                if ProtectedPaths.current().denies_write(resolved, own_scratch=self.scratch_dir):
                    return None, self._protected_denial(path, resolved, write=True)
                return resolved, ""
            relative = workspace.relative(resolved)
            writable = (
                workspace
                if self.writable_root == self.workspace_root
                else RootDirectory.at(self.writable_root)
            )
        except (OSError, RuntimeError, ValueError) as exc:
            return None, f"cannot resolve path: {path} ({exc})"
        if relative is None:
            return None, (
                f"path is outside the workspace: {path}; only the workspace and your scratch directory "
                "are writable"
            )
        if not writable.contains(resolved):
            return None, (
                f"path is outside this session's writable root {self.writable_root}: {path}. "
                "This session may only write inside that directory; leave other files alone "
                "and report what needs to change there"
            )
        if is_in_workspace_cosir(relative):
            return None, (
                f"path is inside the reserved '.cosir' metadata area: {path}. That area is "
                "read-only; write, edit, delete, and move operations must target files "
                "outside '.cosir'."
            )
        if ProtectedPaths.current().denies_write(resolved):
            return None, self._protected_denial(path, resolved, write=True)
        return resolved, ""

    def write_containment(self, resolved: Path) -> Path:
        """``resolve_for_write`` 放行的目标属于哪个写入区：原子写据它在建目录后、替换前复核包含关系。

        写入区只有两个（可写根、本会话临时目录），归属判定只在这里，写工具不各自判断。
        """

        return self.scratch_dir if self.scratch_dir is not None and self._in_scratch(resolved) else self.writable_root

    def _in_scratch(self, resolved: Path) -> bool:
        """``resolved`` 是否落在本会话的临时目录里；没有临时目录或目录还不存在时为否。"""

        if self.scratch_dir is None:
            return False
        try:
            return RootDirectory.at(self.scratch_dir).contains(resolved)
        except FileNotFoundError:
            return False

    @staticmethod
    def _expand_home(path: str) -> Path:
        """只展开开头的 ``~`` 与 ``~/…``（Windows 上 ``~\\…`` 同样）；其余原样。"""

        if path == "~" or (path[:1] == "~" and path[1:2] in HostPlatform.current().separators):
            return Path.home() / path[2:]
        return Path(path)

    def resolve_for_read(self, path: str) -> tuple[Path | None, str]:
        """读一份文件或一个范围（目录）的路径规则；读取文件内容、列目录与搜索的工具都走这里，规则只此一份。

        相对路径以工作区根为基准（保持 ``read_file("src/x.py")`` 的体验），工作区外的绝对路径也允许：读可以
        出工作区，写不行。拒绝设备与伪文件、禁读的受保护路径；不检查存在性与类型（各工具给出各自的提示）。
        返回 ``(resolved_path, "")`` 或 ``(None, error)``，不向上抛出。
        """

        input_error = self._validate_path(path)
        if input_error:
            return None, input_error
        try:
            raw = self._expand_home(path)
            target = raw if raw.is_absolute() else self.workspace_root.resolve() / raw
            if DeviceFiles.current().reaches_device(target):
                return None, self._device_denial(path)
            resolved = target.resolve()
        except (OSError, RuntimeError, ValueError) as exc:
            return None, f"cannot resolve path: {path} ({exc})"
        if ProtectedPaths.current().denies_read(resolved):
            return None, self._protected_denial(path, resolved, write=False)
        return resolved, ""

    @staticmethod
    def _device_denial(path: str) -> str:
        return (
            f"{path} is a device, pipe, socket or pseudo-file (such as /dev, /proc, or NUL/CON on "
            "Windows), which file tools cannot open; use a regular file path"
        )

    @staticmethod
    def _protected_denial(path: str, resolved: Path, *, write: bool) -> str:
        """记录受保护路径拒绝并返回面向模型的说明。"""

        log.warning(
            "protected_path_denied",
            extra={
                "msg": "文件工具访问受保护路径被拒绝",
                "data": {"path": path, "resolved": str(resolved), "write": write},
            },
        )
        return ProtectedPaths.current().denial_message(path, write=write)

    @staticmethod
    def _validate_path(path: object) -> str:
        """返回原始路径输入错误；合法时返回空字符串。

        参数:
            path: 待验证的原始路径值。

        返回:
            空字符串表示合法；否则返回稳定错误说明。

        异常:
            无。

        副作用:
            无。
        """

        if not isinstance(path, str) or not path.strip():
            return "path must be a non-empty string"
        if has_nul(path):
            return "path must not contain NUL characters"
        return ""
