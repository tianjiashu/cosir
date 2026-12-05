"""文件面板的变化推送源（工作区文件与本机文件共用）：按周期比对用户看得见的路径，变了就通知前端重读；不维护文件事实，也不让后端缓存失效。

为什么轮询、不用原生监听：在后端进程里注册原生监听（watchdog / watchfiles 底层的 FSEvents）时，C 扩展等 fseventsd
答复期间不放 GIL，整个后端冻住；系统繁忙时实测一次 18 秒，文件浏览器「加载中」、Agent 输出与全部接口一起卡住。
需求本身也不是监听整个仓库：前端只登记画面上用得到的路径（展开的目录、打开的标签、Markdown 图片、交付物），
几十到几百个路径每秒 stat 一遍是毫秒级，不经过系统文件事件服务，三个平台行为一致。

比对什么：每个路径记文件浏览器的版本 ``version_of``（设备、inode、大小、mtime、ctime），不存在记 ``None``；
前端正是按这个版本重读，所以「通知」与「版本变了」是同一个事实，不另定规则。目录的条目增删、改名会改它的
版本；ctime 由系统维护、改不回去，保留 mtime 的写入（``cp -p`` 覆盖、改写后恢复 mtime）也逃不掉——曾经只比
``(inode, mtime, size)``，这类写入不通知。展开目录里没打开的文件改了内容不会通知：文件树行不显示大小与修改时间。

登记的路径先过所在来源的写法校验（``FileLocation.literal``），被拒的不盯：设备与伪文件不能经轮询去 stat。
两种来源都恒盯系统级的隐藏设置文件：它改了目录树要重算，前端收到 ``changed`` 即整体重读。

不负责：连接寿命（客户端断开由 Starlette 的流式响应取消协程）、工作区删除（界面卸载即断开连接）。
"""

import asyncio
import os
import time
from collections.abc import AsyncIterator, Iterable
from pathlib import Path

from app.common.config.logging.logger import log
from app.service.file_browser.content.file_content import version_of
from app.service.file_browser.location.file_location import FileLocation
from app.common.path.system_cosir import system_file_browser_visibility_file

POLL_INTERVAL_SECONDS = 1.0
# 一次比对超过这个时长就记日志：用来发现登记路径异常多或磁盘异常慢，不影响行为。
SLOW_POLL_SECONDS = 0.1

Stamp = str | None


class WatchedPaths:
    """一条 watch 连接盯着的路径与上一次看到的状态；只在单个连接的协程里使用，不跨连接共享。"""

    def __init__(self, source: dict[str, object], paths: Iterable[Path]) -> None:
        # 只用于日志：标识来源（``FileLocation.log_data``）。
        self.source = source
        self.paths = tuple(sorted(set(paths)))
        # 基准在构造时取：必须早于推给前端的 ready，否则 ready 之后、基准之前的变化会被漏掉。
        self._last = self._stamps()

    @classmethod
    def for_location(cls, location: FileLocation, raws: Iterable[str]) -> "WatchedPaths":
        """按前端登记的路径（``location`` 所在来源的写法）建立。

        恒含来源的锚点（工作区根，``watch_anchors``）与隐藏设置文件。还不存在的路径按字面位置盯着，出现即
        通知；写法非法与设备路径跳过——内容接口负责显示条目错误，一个坏路径不能让其余路径失去更新。

        异常:
            KeyError: 工作区不存在（取锚点时），由 HTTP 边界映射为 404。
        """
        paths = {system_file_browser_visibility_file(), *location.watch_anchors()}
        for raw in raws:
            try:
                paths.add(location.at(raw).literal())
            except (ValueError, OSError):
                continue
        watched = cls(location.log_data(), paths)
        log.info(
            "file_watch_started",
            extra={
                "msg": "文件轮询已开始",
                "data": {**watched.source, "paths": len(watched.paths)},
            },
        )
        return watched

    def poll(self) -> bool:
        """比对一次并更新基准；返回自上次比对以来是否有变化。阻塞的磁盘调用，调用方放进工作线程。"""
        started = time.monotonic()
        current = self._stamps()
        elapsed = time.monotonic() - started
        if elapsed >= SLOW_POLL_SECONDS:
            log.warning(
                "file_watch_slow_poll",
                extra={
                    "msg": "文件轮询较慢",
                    "data": {
                        **self.source,
                        "paths": len(self.paths),
                        "duration_ms": round(elapsed * 1000),
                    },
                },
            )
        changed, self._last = current != self._last, current
        return changed

    async def changes(self) -> AsyncIterator[None]:
        """每个周期比对一次，有变化时产出一次；同一周期内的多次变化自然合并为一次。"""
        while True:
            await asyncio.sleep(POLL_INTERVAL_SECONDS)
            if await asyncio.to_thread(self.poll):
                yield None

    def _stamps(self) -> tuple[Stamp, ...]:
        return tuple(self._stamp(path) for path in self.paths)

    @staticmethod
    def _stamp(path: Path) -> Stamp:
        try:
            return version_of(os.stat(path))
        except OSError:
            return None
