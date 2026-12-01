"""未保存模型的连接测试请求。"""

from app.api.schemas.request.ModelConfigFieldsRequest import ModelConfigFieldsRequest
from app.api.schemas.request.ModelEndpointRequest import ModelEndpointRequest


class ModelConfigTestRequest(ModelConfigFieldsRequest, ModelEndpointRequest):
    """一个模型的字段加上它要走的连接（协议、地址与 Key）；不落库。"""
