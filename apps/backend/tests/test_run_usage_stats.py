"""Run 用量快照与归一用量：``ModelUsage.of`` 的校验与推导，``RunUsageStats`` 的覆盖更新。"""

import pytest

from app.core.llm_provider.base.model_usage import ModelUsage
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats


def test_usage_replaces_previous_snapshot() -> None:
    stats = RunUsageStats()
    stats.add(
        ModelUsage.of(input_tokens=100, output_tokens=10, total_tokens=110, cache_hit_tokens=30)
    )
    assert stats.to_dict()["cache_miss_tokens"] == 70
    # 第二次调用以「覆盖更新」语义替换既有值，而非累加；最终生效的是最后一次请求的快照。
    stats.add(
        ModelUsage.of(
            input_tokens=50,
            output_tokens=5,
            total_tokens=55,
            cache_hit_tokens=10,
            cache_write_tokens=20,
            reasoning_tokens=3,
        )
    )
    assert stats.to_dict() == {
        "input_tokens": 50,
        "output_tokens": 5,
        "total_tokens": 55,
        "cache_hit_tokens": 10,
        "cache_write_tokens": 20,
        "cache_miss_tokens": 40,
        "reasoning_tokens": 3,
    }
    # 这次请求没给的明细不沿用上一次的值：每一项都属于同一次请求。
    stats.add(ModelUsage.of(input_tokens=60, output_tokens=1))
    assert stats.to_dict() == {
        "input_tokens": 60,
        "output_tokens": 1,
        "total_tokens": 61,
        "cache_hit_tokens": None,
        "cache_write_tokens": None,
        "cache_miss_tokens": None,
        "reasoning_tokens": None,
    }


def test_missing_usage_keeps_previous_snapshot_and_unknown_stays_none() -> None:
    stats = RunUsageStats()
    stats.add(None)
    # 一次用量都没有时不伪装成零用量。
    assert stats.to_dict() is None
    stats.add(ModelUsage.of(input_tokens=10, output_tokens=2, total_tokens=12))
    previous = stats.to_dict()
    stats.add(None)
    assert stats.to_dict() == previous


@pytest.mark.parametrize("reported_input", [0, None])
def test_zero_or_missing_input_does_not_overwrite_a_known_input(reported_input: int | None) -> None:
    """个别厂商在流的最后一片把输入记成零：已有的正值保留，其余项照常覆盖。"""
    stats = RunUsageStats()
    stats.add(ModelUsage.of(input_tokens=100, output_tokens=10, total_tokens=110))
    stats.add(ModelUsage.of(input_tokens=reported_input, output_tokens=7, total_tokens=7))
    assert (stats.input_tokens, stats.output_tokens, stats.total_tokens) == (100, 7, 7)

    fresh = RunUsageStats()
    fresh.add(ModelUsage.of(input_tokens=0, output_tokens=0, total_tokens=0))
    assert (fresh.input_tokens, fresh.output_tokens) == (0, 0)


def test_cache_miss_is_hidden_when_provider_does_not_report_cache_details() -> None:
    stats = RunUsageStats()
    stats.add(ModelUsage.of(input_tokens=100, output_tokens=10, total_tokens=110))
    assert stats.to_dict()["cache_miss_tokens"] is None


def test_invalid_provider_token_values_are_ignored_without_interrupting_run() -> None:
    """厂商的用量字段不可信：负值、小数、非有限数与非数值一律视为没给，一项都不剩时整份为 ``None``。"""
    usage = ModelUsage.of(
        input_tokens=-10,
        output_tokens=1.5,
        total_tokens=float("inf"),
        cache_hit_tokens=-2,
        cache_write_tokens="12",
        reasoning_tokens=float("nan"),
    )
    assert usage is None

    stats = RunUsageStats()
    stats.add(usage)
    assert stats.to_dict() is None


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (7, 7),
        (0, 0),
        (7.0, 7),
        (True, None),
        (False, None),
        (None, None),
        (-1, None),
        (1.5, None),
        ("7", None),
        ([7], None),
        ({"value": 7}, None),
        (float("inf"), None),
        (float("nan"), None),
    ],
)
def test_usage_counts_accept_only_non_negative_whole_numbers(raw: object, expected: int | None) -> None:
    usage = ModelUsage.of(input_tokens=1, output_tokens=raw)
    assert usage is not None
    assert usage.output_tokens == expected
    assert usage.output_tokens is None or type(usage.output_tokens) is int


def test_total_is_derived_only_when_both_sides_are_known() -> None:
    assert ModelUsage.of(input_tokens=10, output_tokens=2).total_tokens == 12
    assert ModelUsage.of(input_tokens=0, output_tokens=0).total_tokens == 0
    # 厂商给了总量就用厂商的，哪怕与输入加输出对不上。
    assert ModelUsage.of(input_tokens=10, output_tokens=2, total_tokens=20).total_tokens == 20
    # 给的总量无效时同样由输入加输出补上。
    assert ModelUsage.of(input_tokens=10, output_tokens=2, total_tokens=-1).total_tokens == 12
    assert ModelUsage.of(input_tokens=10, output_tokens=None).total_tokens is None
    assert ModelUsage.of(input_tokens=None, output_tokens=2).total_tokens is None


def test_cache_miss_is_derived_only_from_the_same_requests_input_and_hit() -> None:
    assert ModelUsage.of(input_tokens=100, output_tokens=1, cache_hit_tokens=30).cache_miss_tokens == 70
    assert ModelUsage.of(input_tokens=100, output_tokens=1, cache_hit_tokens=0).cache_miss_tokens == 100
    # 命中数比输入还大（厂商口径不一致）时不出现负的未命中。
    assert ModelUsage.of(input_tokens=10, output_tokens=1, cache_hit_tokens=30).cache_miss_tokens == 0
    # 缺任一侧都不推导，避免拿两次请求的数字相减。
    assert ModelUsage.of(input_tokens=100, output_tokens=1).cache_miss_tokens is None
    assert ModelUsage.of(input_tokens=None, output_tokens=1, cache_hit_tokens=30).cache_miss_tokens is None
    assert ModelUsage.of(input_tokens=0, output_tokens=1, cache_hit_tokens=0).cache_miss_tokens is None
    # 写缓存只是如实记录，不参与未命中的推导。
    written = ModelUsage.of(input_tokens=100, output_tokens=1, cache_hit_tokens=30, cache_write_tokens=50)
    assert (written.cache_write_tokens, written.cache_miss_tokens) == (50, 70)


def test_usage_with_nothing_valid_is_none_and_the_value_is_immutable() -> None:
    assert ModelUsage.of(input_tokens=None, output_tokens=None) is None
    assert ModelUsage.of(input_tokens="x", output_tokens=[]) is None
    # 只有明细也算有用量。
    only_detail = ModelUsage.of(input_tokens=None, output_tokens=None, reasoning_tokens=4)
    assert only_detail is not None and only_detail.reasoning_tokens == 4

    usage = ModelUsage.of(input_tokens=1, output_tokens=1)
    with pytest.raises(Exception, match="frozen"):
        usage.input_tokens = 2  # type: ignore[misc]
    with pytest.raises(Exception, match="[Ee]xtra"):
        ModelUsage(input_tokens=1, prompt_tokens=1)  # type: ignore[call-arg]
