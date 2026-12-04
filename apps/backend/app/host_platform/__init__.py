"""宿主操作系统事实（见 ``host_platform.py``）。导入本包即登记三个平台单例并按真实平台选定当前平台。"""

from app.host_platform.host_platform import HostPlatform
from app.host_platform.linux_platform import LinuxPlatform
from app.host_platform.mac_platform import MacPlatform
from app.host_platform.windows_platform import WindowsPlatform

HostPlatform.install(MacPlatform(), WindowsPlatform(), LinuxPlatform())
