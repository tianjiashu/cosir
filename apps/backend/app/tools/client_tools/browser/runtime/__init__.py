"""内置浏览器在后端的运行时事实：标签、下载与页面都归宿主，这里只管宿主要用的上下文与资源回收。

- ``tab_context``：宿主管理标签要用、只有后端知道的事实（Agent 与用户两条路径共用）；
- ``tab_reclaim``：Session 删除后的回收通知与链路连上时的对账。

不依赖浏览器工具（``tests/test_browser_runtime_import_boundary.py`` 守卫）：工具与应用层调它，反过来不行。
"""
