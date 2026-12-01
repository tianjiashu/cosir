"""模型目录发现请求。"""

from app.api.schemas.request.ModelEndpointRequest import ModelEndpointRequest


class ModelDiscoveryRequest(ModelEndpointRequest):
    """请求远端模型目录所需的连接字段；Base URL 的路径会被保留，协议实现在其后追加模型列表的路径。"""
