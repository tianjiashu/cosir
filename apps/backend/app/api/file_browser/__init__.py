"""文件浏览器 HTTP API 包（与 ``app.service.file_browser`` 对应）。

- :mod:`app.api.file_browser.workspace_files`：``/workspaces/{id}/files/*``，路径相对工作区根；
- :mod:`app.api.file_browser.local_files`：``/local-files/*``，本机绝对路径；
- :mod:`app.api.file_browser.visibility`：``/file-browser/visibility``，系统级隐藏设置；
- :mod:`app.api.file_browser.errors`：文件错误在 HTTP 层的唯一映射；
- :mod:`app.api.file_browser.blocking_reads`：磁盘读取移出事件循环、客户端断开即取消；
- :mod:`app.api.file_browser.ndjson_streams`：搜索结果与变化推送的 NDJSON 流响应。

路由以模块级 ``@app.*`` 注册，由 ``app.app`` 显式导入各路由模块；本包不在 ``__init__`` 里隐式导入子模块。
"""
