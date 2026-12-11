"""内置浏览器（客户端工具的一族）：浏览器与标签页都在桌面宿主里，后端不保存。

- 各工具一个模块，清单在 ``browser_tools``；``args/`` 是参数模型，``rendering`` 把结果写成模型正文；
- ``runtime/``：标签上下文与回收，删除 Session、应用启动与 HTTP 入口也用。

这里不导入任何工具：导入 ``runtime`` 会先执行本文件，一旦在这里转出工具，那些入口就会连带加载整套工具，
还可能循环导入（``tests/test_browser_runtime_import_boundary.py`` 守卫）。
"""
